import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { type Caller, literal, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { heldFieldDecrypter, withFieldEncrypter } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { maskSecrets } from '../redaction/index.ts';
import type { Ctx } from '../types.ts';
import { queueMessageCheck } from './allowed.ts';
import {
  agentEnded,
  alreadyAnswered,
  boardPerson,
  everyAgentEnded,
  noTalk,
  notMissed,
  questionChanged,
} from './board-caller.ts';
import { ASKED, seenAt, showBoard } from './board-rows.ts';
import type {
  BoardAgent,
  BoardAnswer,
  BoardMessage,
  BoardMissing,
  BoardNames,
  BoardSent,
} from './board-types.ts';
import { TEXT_COLUMN } from './send.ts';
import { hasEnded } from './sessions.ts';
import { messagesOn } from './settings.ts';
import type { Waiting } from './take.ts';
import { countMessage, writeWords } from './talks.ts';
import type { IncomingMessage, MessageKind } from './types.ts';
import { type PersonWords, saysNothing, showPerson } from './words.ts';

/** An agent the words go to. */
type Reader = { id: string; personId: string };
/** A question of the talk that has no answer. */
type Question = {
  id: string;
  fromId: string;
  /** null once it was deleted */
  textEnc: Buffer | null;
  /** not newer than what the person had before them. true too when that is not known */
  seen: boolean;
  /** false for one of a session that somebody else made private: no answer gets there */
  reached: boolean;
};
type Answer = {
  talk: string;
  text: string;
  question?: string | undefined;
  id?: string | undefined;
  /** The same words once more, to these agents alone: each must have missed them. */
  agents?: string[] | undefined;
};
/** What a copy of the words answers: the question its agent reads it as the answer to, and those it settles. */
type Answers = { replyTo: string | null; answers: string | null };

/**
 * How many agents an answer went to. Under an access rule words to another person's or a team agent wait for
 * their check (425-agent-message-access.sql): `checking` get them within seconds or never, `refused` not. The
 * person asks again with the answer's id. `missing` names those waiting or without them, and `agents` their
 * names. Without, the answer is the three numbers alone.
 */
export type SentAnswer = BoardSent &
  Partial<{ missing: BoardMissing[]; agents: BoardAgent[] } & BoardNames>;

/** A row of an answer that its agent does not have, as the database keeps it. */
type Miss = { agent: string; state: 'checking' | 'refused'; why: string | null };
/** What a refusal is called for a person (refused_why, MESSAGE_REFUSALS). One from before it was kept counts as a rule's. */
const REFUSED: Record<string, BoardMissing['state']> = {
  covered: 'kept',
  down: 'unchecked',
  gone: 'ended',
};
const missingOf = (rows: Miss[]): BoardMissing[] =>
  rows.map(({ agent, state, why }) => ({
    agent,
    state: state === 'checking' ? 'checking' : (REFUSED[why ?? ''] ?? 'kept'),
  }));
/** The rows of one answer that are not with their agent, oldest first: `m` is a row of it. */
const MISSING = sql`coalesce(json_agg(json_build_object('agent', m.to_id, 'state', m.state, 'why', m.refused_why)
                                      order by m.created_at, m.id)
                             filter (where m.state in ('checking', 'refused')), '[]')`;

/** What somebody wrote into the talk after this answer was, and people could read before it. */
class Overtaken extends Error {}

/**
 * POST agent-board/talks/{talk}/answer: a person's words to a talk's agents, a message each. They settle what
 * the person had before them: `question` alone when the page says which it showed, else every open question
 * up to their mark. The talk is chosen, so no placeMessage.
 *
 * `id` is the page's id for this answer and seeds the message ids, so a second request sends nothing and
 * reports on the first. A failed one wrote nothing and may be resent.
 *
 * With `agents` earlier words go again to those that did not get them, answering what they answered then, so
 * `question` is ignored.
 */
export async function answerTalk(ctx: Ctx, caller: Caller, input: Answer): Promise<SentAnswer> {
  boardPerson(caller);
  requireScope(caller, 'remember');
  // An AI client a person signed in is not that person (isPerson in access-rules/overrule.ts). It
  // holds for a tool of /mcp alone, and none calls this: over HTTP nobody can tell the two apart.
  if (caller.via === 'mcp') {
    throw new DomainError('forbidden', 'Only a person does that on the message board');
  }
  if (saysNothing(input.text)) throw new DomainError('invalid_request', 'The answer is empty');
  // What an agent writes goes through this on its machine.
  const text = maskSecrets(input.text).text;
  for (let tries = 1; ; tries += 1) {
    try {
      const sent = await withPrincipal(ctx.db, caller, async (tx) =>
        named(
          tx,
          ctx,
          caller,
          input.talk,
          await sendAnswer(tx, ctx, caller, { ...input, text }, tries < 3),
        ),
      );
      if (sent.checking > 0) await queueMessageCheck(ctx, caller.workspaceId);
      return sent;
    } catch (error) {
      if (!(error instanceof Overtaken)) throw error;
    }
  }
}

/**
 * The agents without the words, named as the talk names them, with their jobs and those people: a job the
 * reader may not read has the talk's times only.
 */
async function named(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  talk: string,
  answer: Fate,
): Promise<SentAnswer> {
  const { sent, checking, refused, missing } = answer;
  if (missing.length === 0) return { sent, checking, refused };
  const shown = await showBoard(tx, ctx, caller, {
    talks: [talk],
    agents: missing.map(({ agent }) => agent),
  });
  const agents = [...shown.agents.values()];
  const jobs = [...shown.jobs.values()].filter(({ id }) => agents.some(({ job }) => job === id));
  const people = [...shown.people.values()].filter(({ id }) => jobs.some((j) => j.person === id));
  return { sent, checking, refused, missing, agents, people, jobs };
}

type Fate = BoardSent & { missing: BoardMissing[] };

async function sendAnswer(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  input: Answer,
  mayRepeat: boolean,
): Promise<Fate> {
  const { workspaceId, principalId: me } = caller;
  const { text } = input;
  if (!(await messagesOn(tx, workspaceId))) {
    throw new DomainError('not_found', 'Agent messages are off');
  }
  // Two people answering at once go one after the other, as does the same answer twice. Their talk mark is
  // taken too: marking done takes mark then talk (markTalk), as delivery of waiting words does
  // (deliverPersons), so the two cannot deadlock.
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${`agent_talk_answer:${input.talk}`}, 0)),
           (select 1 from agent_talk_marks a
             where a.workspace_id = app_workspace_id() and a.person_id = ${me}
               and a.talk_id = ${input.talk} for no key update)`);
  const answerId = input.id ?? randomUUID();
  const firstId = messageIdOf(workspaceId, me, input.talk, answerId);
  const { talk, open } = await talkNow(tx, me, input.talk, firstId, answerId);
  // An answer that was sent before is found by its id before anything else is asked of the talk: the
  // page asks again with it to hear what became of the words, and nothing goes twice (DEV-34212).
  const { sent, checking, refused } = talk;
  if (sent + checking + refused > 0) {
    return { sent, checking, refused, missing: missingOf(talk.missing) };
  }
  // So is one that settled their own questions and went to nobody (settleAlone): no row holds its
  // words, and the questions it settled hold its id.
  if (talk.settled) return { sent: 0, checking: 0, refused: 0, missing: [] };
  if (talk.other) {
    throw alreadyAnswered(
      `${talk.otherName || 'Somebody else'} already answered. Open the talk again to see what they wrote.`,
    );
  }
  const { readers, receivers, of, alone } = input.agents
    ? await whoMissed(tx, ctx, caller, talk.id, text, input.agents)
    : await whoGetsIt(tx, ctx, caller, talk, open, input.question);
  if (alone) return settleAlone(tx, caller, talk.id, alone, answerId);
  const ids = receivers.map((_, i) => (i === 0 ? firstId : besideId(firstId)));
  const sealed = await withFieldEncrypter(tx, ctx, workspaceId, (encrypt) =>
    ids.map((id) => Buffer.from(encrypt(TEXT_COLUMN, id, text))),
  );
  /** The rows that are there at once, by their receiver. The others wait: the database says which. */
  const there = new Map<string, string>();
  let writtenAt = '';
  for (const [i, to] of receivers.entries()) {
    const { replyTo, answers } = of(to);
    const [row] = await tx.execute<{ at: string; state: string }>(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_person_id, to_id,
                                  to_person_id, reply_to, text_enc, ready_at, created_at, talk_id,
                                  audience_id, by_person, answers, answer_id)
      values (${ids[i]}, ${workspaceId}, 'note', 'ready', ${me}, ${to.id}, ${to.personId}, ${replyTo},
              ${sealed[i]}, now(), clock_timestamp(), ${talk.id}, ${talk.audienceId}, true,
              ${answers}::uuid[], ${answerId})
      returning created_at::text as at, state`);
    if (row?.state !== 'ready') continue;
    there.set(to.id, ids[i] as string);
    writtenAt = row.at;
  }
  const counted = readers.flatMap(({ id }) => there.get(id) ?? []);
  // In this order, as sendMessage does and for its reasons.
  await Promise.all([
    ...counted.map((id) => writeWords(tx, id, text)),
    recordAudit(tx, caller, {
      action: 'message.send',
      resourceKind: 'agent_message',
      resourceId: firstId,
      detail: {
        kind: 'note',
        byPerson: true,
        talkId: talk.id,
        toIds: readers.map(({ id }) => id),
      },
    }),
    ...counted.map((id) => countMessage(tx, id)),
  ]);
  const done = {
    sent: counted.length,
    checking: ids.length - counted.length,
    refused: 0,
    missing: receivers.flatMap(({ id }) =>
      there.has(id) ? [] : [{ agent: id, state: 'checking' as const }],
    ),
  };
  // Nothing of it stands in the talk yet.
  if (counted.length === 0) return done;
  // Their own words are not unread to them. With anything else in the talk that they did not see,
  // also what came in since this transaction read it, it stays unread.
  const [end] = await tx.execute<{ overtaken: boolean }>(sql`
    with own as (
      update agent_talk_marks a set read_at = k.last_at from agent_talks k
       where a.workspace_id = app_workspace_id() and a.person_id = ${me} and a.talk_id = ${talk.id}
         and k.workspace_id = app_workspace_id() and k.id = a.talk_id
         and a.read_at >= ${talk.lastAt}::timestamptz and k.messages = ${talk.messages + counted.length})
    select k.last_at > ${writtenAt}::timestamptz as overtaken from agent_talks k
     where k.workspace_id = app_workspace_id() and k.id = ${talk.id}`);
  // An agent's message was written after these words and counted before them, so whoever opened the talk
  // between has a mark newer than words they never saw and could answer too. Written once more, as the
  // newest.
  if (end?.overtaken && mayRepeat) throw new Overtaken();
  return done;
}

/**
 * A person's answer no agent is left to read: the asker ended and the session above it is a team agent's,
 * which reads nothing of this talk. The person's own questions are settled (settle_agent_questions); no
 * message is written and the words are kept nowhere. One event, ids only.
 *
 * Not somebody else's question, nor one whose asker was only quiet and can return: that stays open and the
 * person is told nobody would read the words now. `answerId` marks the questions, so a repeat reports on the
 * first.
 */
async function settleAlone(
  tx: Tx,
  caller: Caller,
  talkId: string,
  questions: string[],
  answerId: string,
): Promise<Fate> {
  const [row] = await tx.execute<{ settled: number }>(sql`
    select settle_agent_questions(${talkId}::uuid, ${`{${questions.join(',')}}`}::uuid[],
                                  ${answerId}::uuid) as settled`);
  if (!row?.settled) throw everyAgentEnded();
  await recordAudit(tx, caller, {
    action: 'message.send',
    resourceKind: 'agent_talk',
    resourceId: talkId,
    detail: { kind: 'note', byPerson: true, talkId, toIds: [], settled: row.settled },
  });
  return { sent: 0, checking: 0, refused: 0, missing: [] };
}

/**
 * `readers` in job order, `receivers` in write order. `alone`: nobody can read them, and these are the
 * questions they settle.
 */
type Receivers = {
  readers: Reader[];
  receivers: Reader[];
  of: (to: Reader) => Answers;
  alone?: string[];
};

/** Every agent in the talk, with what the words answer. */
async function whoGetsIt(
  tx: Tx,
  ctx: Ctx,
  { workspaceId, principalId: me }: Caller,
  talk: Talk,
  open: Question[],
  question: string | undefined,
): Promise<Receivers> {
  const { answers, named } = await whatIsAnswered(tx, ctx, workspaceId, open, question);
  const { readers, keptOut } = await readersOf(tx, talk.id);
  // Nobody is left to read them: the person is told so. Except where the agent above an ended asker is kept
  // out of the talk: then the words settle the person's own questions (settleAlone).
  if (readers.length === 0 && !(keptOut && answers.length > 0)) throw everyAgentEnded();
  // The asker goes first, so no other agent's row settles its question while the words wait
  // (agent_questions_settled). Then other people's agents, as one may stand for an ended asker, and last the
  // person's own, which get them at once.
  const asked = (to: Reader) => answers.some(({ fromId }) => fromId === to.id);
  const rank = (to: Reader) => (asked(to) ? 0 : to.personId !== me ? 1 : 2);
  const settles = answers.length > 0 ? `{${answers.map(({ id }) => id).join(',')}}` : null;
  return {
    readers,
    receivers: [0, 1, 2].flatMap((at) => readers.filter((to) => rank(to) === at)),
    ...(readers.length === 0 ? { alone: answers.map(({ id }) => id) } : {}),
    of: (to) => ({
      // Its own newest. Else the one the person answered: that is how it reads that it was another's.
      replyTo: answers.findLast(({ fromId }) => fromId === to.id)?.id ?? named?.id ?? null,
      answers: settles,
    }),
  };
}

/** `agents` alone. Throws unless the last time these words went to each of them it did not get them. */
async function whoMissed(
  tx: Tx,
  ctx: Ctx,
  { workspaceId, principalId: me }: Caller,
  talk: string,
  text: string,
  agents: string[],
): Promise<Receivers> {
  const ids = [...new Set(agents.map((id) => id.toLowerCase()))];
  type Row = Answers & { id: string; to: string; state: string; textEnc: Buffer | null };
  const rows = await tx.execute<Row>(sql`
    select m.id, m.to_id as to, m.state, m.text_enc as "textEnc", m.reply_to as "replyTo",
           m.answers::text as answers
      from agent_messages m
     where m.workspace_id = app_workspace_id() and m.talk_id = ${talk} and m.by_person
       and m.from_person_id = ${me} and m.to_id = any(${`{${ids.join(',')}}`}::uuid[])
     order by m.created_at desc, m.id desc`);
  const { decrypt, end } = await heldFieldDecrypter(tx, ctx, workspaceId);
  const last = new Map<string, Row>();
  try {
    for (const row of rows) {
      if (last.has(row.to) || !row.textEnc) continue;
      if (decrypt(TEXT_COLUMN, row.id, row.textEnc) === text) last.set(row.to, row);
    }
  } finally {
    end();
  }
  if (ids.some((id) => last.get(id)?.state !== 'refused')) throw notMissed();
  const readers = (await readersOf(tx, talk)).readers.filter(({ id }) => ids.includes(id));
  if (readers.length < ids.length) throw agentEnded();
  return { readers, receivers: readers, of: ({ id }) => last.get(id) as Row };
}

/** The id of the first message of the answer a page calls `id`: the same for each request with it. */
function messageIdOf(
  ...names: [workspace: string, person: string, talk: string, id: string]
): string {
  const hex = createHash('sha256').update(names.join('/').toLowerCase()).digest('hex');
  // Version 8: an id made in a way of one's own.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The ids of one answer's messages have the start of its first one's, and nothing else has.
const TAIL = 12;
const startOf = (firstId: string) => firstId.slice(0, -TAIL);
const besideId = (firstId: string): string =>
  startOf(firstId) + randomBytes(TAIL / 2).toString('hex');

type Talk = {
  id: string;
  audienceId: string;
  messages: number;
  /**
   * When it was last written in as this person may know, as text: a JavaScript date has no microseconds and
   * would never compare equal.
   */
  lastAt: string;
  /** Whether another person answered since this one opened the talk, or ever if they never did. */
  other: boolean;
  otherName: string | null;
  /** This very answer settled questions of the person's own agents before, and went to nobody. */
  settled: boolean;
} & BoardSent & { missing: Miss[] }; // what became of this very answer, when it was sent before

/**
 * The talk once nobody else answers it, with its unanswered questions, oldest first. One statement, so it
 * re-checks membership: they may have waited for the lock.
 */
async function talkNow(
  tx: Tx,
  me: string,
  talkId: string,
  firstId: string,
  answerId: string,
): Promise<{ talk: Talk; open: Question[] }> {
  type Row = Talk & { member: boolean; q: string | null } & Omit<Question, 'id'>;
  const rows = await tx.execute<Row>(sql`
    select exists (select 1 from workspace_members w
                    where w.workspace_id = app_workspace_id() and w.principal_id = ${me}) as member,
           k.id, k.audience_id as "audienceId", k.messages, last.at::text as "lastAt",
           mine.sent, mine.checking, mine.refused, mine.missing,
           exists (select 1 from agent_messages d
                    where d.workspace_id = app_workspace_id() and d.talk_id = k.id and d.kind = 'question'
                      and d.from_person_id = ${me} and d.answered_at is not null
                      and d.answer_id = ${answerId}::uuid) as settled,
           o.id is not null as other, p.display_name as "otherName",
           q.id as q, q.from_id as "fromId", q.text_enc as "textEnc", s.id is not null as reached,
           q.created_at <= coalesce(a.read_at, 'infinity') as seen
      from (select 1) one
      left join lateral (
        select ${seenAt(ASKED)} as at from agent_talks t
         where t.workspace_id = app_workspace_id() and t.id = ${talkId} offset 0) last on true
      left join agent_talks k
        on k.workspace_id = app_workspace_id() and k.id = ${talkId} and last.at is not null
      left join agent_talk_marks a
        on a.workspace_id = app_workspace_id() and a.person_id = ${me} and a.talk_id = k.id
      cross join lateral (
        select (count(*) filter (where m.state in ('ready', 'delivered')))::int as sent,
               (count(*) filter (where m.state = 'checking'))::int as checking,
               (count(*) filter (where m.state = 'refused'))::int as refused,
               ${MISSING} as missing
          from agent_messages m
         where m.id between ${startOf(firstId) + '0'.repeat(TAIL)} and ${startOf(firstId) + 'f'.repeat(TAIL)}
           and m.talk_id = k.id and m.by_person and m.from_person_id = ${me}) mine
      left join lateral (
        select m.id, m.from_person_id from agent_messages m
         where m.workspace_id = app_workspace_id() and m.talk_id = k.id and m.by_person
           and m.from_person_id <> ${me} and m.created_at > coalesce(a.read_at, '-infinity')
         order by m.created_at desc, m.id desc limit 1) o on true
      left join principals p on p.id = o.from_person_id
      left join agent_messages q
        on q.workspace_id = app_workspace_id() and q.talk_id = k.id and q.kind = 'question'
       and q.answered_at is null and q.state in ('ready', 'delivered')
      left join agent_sessions s on s.id = q.from_id
     order by q.created_at, q.id`);
  const [talk] = rows;
  if (!talk?.member) throw new DomainError('not_found', 'No such workspace');
  if (!talk.id) throw noTalk();
  const open = rows.flatMap(({ q, fromId, textEnc, seen, reached }) =>
    q === null ? [] : [{ id: q, fromId, textEnc, seen, reached }],
  );
  return { talk, open };
}

/**
 * Which questions the words settle, oldest first. `named`: the one question the page showed, null when it
 * showed none: then the words are for every agent. Throws when the shown question is no longer asked.
 */
async function whatIsAnswered(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  open: Question[],
  question: string | undefined,
): Promise<{ answers: Question[]; named: Question | null }> {
  // No answer gets to an agent that is not reached.
  const settled = (questions: Question[]) => questions.filter(({ reached }) => reached);
  const seen = open.filter((one) => one.seen);
  if (question === undefined) return { answers: settled(seen), named: null };
  const { decrypt, end } = await heldFieldDecrypter(tx, ctx, workspaceId);
  const textOf = ({ id, textEnc }: Pick<Question, 'id' | 'textEnc'>) =>
    textEnc ? decrypt(TEXT_COLUMN, id, textEnc) : '';
  // Once, and not for each of 200 questions again: 16,000 characters made for it took 110 ms so.
  const line = onOneLine(question);
  try {
    const same = open.filter((one) => isShownAs(textOf(one), line));
    // Two agents may ask in the same words. The person means the one they had before them, and with
    // a mark older than each of them the first.
    const meant = same.some((one) => one.seen) ? same.filter((one) => one.seen) : same.slice(0, 1);
    const newest = meant.at(-1);
    if (newest) return { answers: settled(meant), named: newest };

    throw questionChanged();
  } finally {
    end();
  }
}

const onOneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** How much of a question the board shows. */
const SHOWN = 300;
/** Whether the board shows a question's text as `line`, which is on one line: as it is, or cut, with no half of an emoji. */
function isShownAs(text: string, line: string): boolean {
  const whole = onOneLine(text);
  const cut = whole.slice(0, SHOWN).replace(/[\ud800-\udbff]$/, '');
  return whole !== '' && (whole === line || cut.trim() === line);
}

/**
 * Every agent that wrote or got a message in the talk, once each; for an ended one the nearest live one
 * above, in job order, the order countMessage takes job rows, so sends cannot deadlock.
 *
 * In a talk somebody keeps to their own agents, only an own agent of the ended one's person stands for it: a
 * session keeps its orchestrator when turned private, even a team agent's, which reads nothing here. `asker`
 * carries that person up the chain; `may` says whether a session may stand in, and one that may not is passed
 * over. `keptOut`: one was, so with no reader the words go to settleAlone.
 */
async function readersOf(tx: Tx, talkId: string): Promise<{ readers: Reader[]; keptOut: boolean }> {
  const open = sql`(select k.audience_id = k.workspace_id from agent_talks k where k.id = ${talkId})`;
  const rows = await tx.execute<{ id: string | null; personId: string; keptOut: boolean }>(sql`
    with recursive up as (
      select s.id, s.person_id, s.parent_id, coalesce(s.job_id, s.root_id) as job_id,
             ${hasEnded(sql`s`, sql`r`)} as ended, 0 as steps, s.principal_id as key,
             s.person_id as asker, true as may
        from agent_sessions s join agent_sessions r on r.id = s.root_id
       where s.workspace_id = app_workspace_id()
         and s.id in (select unnest(array[m.from_id, m.to_id]) from agent_messages m
                       where m.workspace_id = app_workspace_id() and m.talk_id = ${talkId})
      union
      select s.id, s.person_id, s.parent_id, coalesce(s.job_id, s.root_id),
             ${hasEnded(sql`s`, sql`r`)}, up.steps + 1, up.key, up.asker,
             coalesce(${open} or agent_own(up.asker, up.key, s.person_id, agent_session_reader(s.id)), false)
        from up join agent_sessions s on s.id = up.parent_id
                join agent_sessions r on r.id = s.root_id
       where (up.ended or not up.may) and up.steps < 10 and s.workspace_id = app_workspace_id()
    )
    select t.id, t.person_id as "personId", kept.out as "keptOut"
      from (select coalesce(bool_or(not may), false) as out from up) kept
      left join (select distinct id, person_id, job_id from up where not ended and may) t on true
     order by t.job_id, t.id`);
  return {
    readers: rows.flatMap(({ id, personId }) => (id === null ? [] : [{ id, personId }])),
    keptOut: rows[0]?.keptOut === true,
  };
}

/**
 * An own answer in a talk, before it is known which page message holds it. `row`: one copy of its words, the
 * oldest that went out, else the oldest.
 */
export type OwnAnswer = Omit<BoardAnswer, 'message' | 'text'> & { row: string };

/**
 * The reader's answers in a talk that not every agent has: the 200 newest whose rows are `among` the page's
 * messages, oldest first. Only their writer reads such rows. One statement, in the caller's transaction.
 */
export async function ownAnswers(
  tx: Tx,
  me: string,
  talk: string,
  among: SQL,
): Promise<OwnAnswer[]> {
  type Row = BoardSent & { id: string | null; at: string; missing: Miss[]; row: string };
  const rows = await tx.execute<Row>(sql`
    select (array_agg(m.answer_id))[1] as id, min(m.created_at) as at,
           (count(*) filter (where m.state in ('ready', 'delivered')))::int as sent,
           (count(*) filter (where m.state = 'checking'))::int as checking,
           (count(*) filter (where m.state = 'refused'))::int as refused,
           ${MISSING} as missing,
           (array_agg(m.id order by m.state in ('ready', 'delivered') desc, m.created_at, m.id))[1] as row
      from agent_messages m
     where m.workspace_id = app_workspace_id() and m.talk_id = ${literal(talk)}::uuid and m.by_person
       and m.from_person_id = ${literal(me)}::uuid ${among}
     group by left(m.id::text, ${sql.raw(String(36 - TAIL))})
    having count(*) filter (where m.state in ('checking', 'refused')) > 0
     order by min(m.created_at) desc limit 200`);
  return [...rows].reverse().map(({ at, missing, ...one }) => ({
    ...one,
    at: new Date(at).toISOString(),
    missing: missingOf(missing),
  }));
}

/**
 * The answers as the page has them: under the message holding their words for the agents that got them, else
 * with the words. `copies` says which message each row was merged into (together in board.ts).
 */
export function answersOn(
  own: OwnAnswer[],
  messages: BoardMessage[],
  copies: Map<string, string>,
  rows: Map<string, BoardMessage>,
): BoardAnswer[] {
  const shown = new Set(messages.map(({ id }) => id));
  const wordsOf = ({ row }: OwnAnswer) => rows.get(row)?.text ?? null;
  /** The same words went to this agent once more after `one`. */
  const isAgain = (one: OwnAnswer, i: number, agent: string): boolean => {
    const words = wordsOf(one);
    const later = own.slice(i + 1).filter((other) => wordsOf(other) === words);
    return (
      words !== null &&
      (later.some(({ missing }) => missing.some((miss) => miss.agent === agent)) ||
        [...rows.values()].some(
          ({ person, text, to, at }) =>
            person === rows.get(one.row)?.person &&
            text === words &&
            to.includes(agent) &&
            at > one.at,
        ))
    );
  };
  return own.map((one, i) => {
    const { id, row, at, sent, checking, refused } = one;
    const holds = copies.get(row) ?? row;
    const message = sent > 0 && shown.has(holds) ? holds : null;
    const missing = one.missing.map((miss) =>
      isAgain(one, i, miss.agent) ? { ...miss, again: true as const } : miss,
    );
    const words = sent === 0 ? { text: wordsOf(one) } : {};
    return { id, message, ...words, at, sent, checking, refused, missing };
  });
}

/**
 * A person's words among what a session takes, by message id; no statement when none. by_person decides, as
 * only a person can write it, even when the session is hidden from the reader.
 */
export async function personWords(
  ask: (statement: SQL) => Promise<(PersonWords & { id: string })[]>,
  rows: { id: string; kind: MessageKind; fromId: string | null }[],
): Promise<Map<string, PersonWords>> {
  const theirs = rows.filter((row) => row.fromId === null && row.kind !== 'notice');
  if (theirs.length === 0) return new Map();
  // `about` comes from a notice too: two agents One Brain told of each other may never have written.
  // A question the reader may not see is still somebody else's: `asker` is '' then, never null.
  const found = await ask(sql`
    select m.id, p.display_name as name, m.from_person_id = m.to_person_id as own, w.address as about,
           case when m.reply_to is not null and a.from_id is distinct from m.to_id
                then coalesce(s.address, '') end as asker,
           (select string_agg(q.ref, ' ' order by q.created_at, q.id) from agent_messages q
             where q.id = any (m.answers) and q.from_id = m.to_id) as ref,
           (select string_agg(q.ref, ' ' order by q.created_at, q.id) from agent_messages q
             where q.talk_id = m.talk_id and q.from_id = m.to_id and q.kind = 'question'
               and q.answered_at is null and q.created_at < m.created_at) as open
      from agent_messages m
      left join principals p on p.id = m.from_person_id
      left join agent_messages a on a.id = m.reply_to
      left join agent_sessions s on s.id = a.from_id
      left join lateral (
        select o.address from agent_messages c
          join agent_sessions o
            on o.id = case when c.from_id = m.to_id then c.to_id else coalesce(c.from_id, c.about_id) end
         where c.talk_id = m.talk_id and not c.by_person and m.to_id in (c.from_id, c.to_id)
         order by c.created_at desc, c.id desc limit 1) w on m.reply_to is null
     where m.workspace_id = app_workspace_id() and m.by_person
       and m.id = any (${literal(`{${theirs.map(({ id }) => id).join(',')}}`)}::uuid[])`);
  return new Map(found.map(({ id, ...words }) => [id, words]));
}

/** A person's words as the session takes them: they wake it, and are the answer it waits for. */
export function personMessage(row: Waiting, words: PersonWords, text: string): IncomingMessage {
  return {
    id: row.id,
    to: row.toAddress,
    agent: row.agent,
    kind: words.ref ? 'answer' : words.asker === null ? 'note' : 'notice',
    wake: true,
    show: showPerson(words, text),
    sentAt: new Date(row.sentAt).toISOString(),
  };
}
