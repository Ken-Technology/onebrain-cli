import { setTimeout as pause } from 'node:timers/promises';
import { type JobSender, log, messageCheckKey, QUEUES, sendJob } from '@onebrain/core';
import { LoopNotReady, literal, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { versionsOf } from '../access-rules/check.ts';
import { judgeMessages, TEXTS_PER_CALL, talksToModel } from '../access-rules/judge.ts';
import { activeRules, keysOf } from '../access-rules/keys.ts';
import { holdRules } from '../access-rules/lock.ts';
import type { RuleForModel, RuleVerdict } from '../access-rules/types.ts';
import { IntegrityError, withFieldDecrypter } from '../crypto/fields.ts';
import { decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import type { KnownBefore } from '../loop/prompts/access.ts';
import { uuids } from '../loop/uuids.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps, WorkerDeps } from '../types.ts';
import { TEXT_COLUMN } from './send.ts';
import { settleBoardNames } from './summaries.ts';
import { countMessage, placeMessage } from './talks.ts';
import type { MessageKind } from './types.ts';
import { writeNotice } from './wake-notice.ts';
import { refusal } from './words.ts';

// Messages between agents, and a person's words to them from the board, judged against the access rules. One
// to a teammate's or a team agent waits as `checking` until checkMessages says its receiver may read it. One
// to an agent of the same person is there at once, and checkForBoard says later who else may. The database
// decides which waits (packages/db/sql/425-agent-message-access.sql). No audit event here: the send recorded
// one.

/**
 * How long the sender's agent waits for a verdict at most, counted from the send, or from when messages came
 * back on.
 */
export const MESSAGE_CHECK_MS = 8_000;
/**
 * How many jobs of one worker check one workspace at once. Of the worker's four readers for all workspaces,
 * one is left to the others when a model hangs or a workspace sends a thousand messages.
 */
export const MESSAGE_CHECKS_AT_ONCE = 3;
/** How often texts are judged again when the rules changed while the model was asked. */
const JUDGED_AGAIN = 2;
/** The most text one call reads, but always one message whole: as access-rules/check.ts. */
const MAX_CHARS = 40_000;
/** The most a message's receiver is taken to know from before it, and the most messages that is read from. */
export const KNOWN_CHARS = 4_000;
const KNOWN_ROWS = 100;
const BOARD_BUDGET_MS = 4 * 60_000;
/** How long a message waits before it looks again whether another job settled what waits beside it. */
const BESIDE_MS = 250;
/** The workspace, while its messages are on. */
const SWITCHED_ON = sql`(select w.id from workspaces w where w.id = app_workspace_id() and w.agent_messages)`;
/** What was sent under a rule and nobody judged yet. The older ones are another job's (older.ts). */
const UNJUDGED = sql`m.access_keys is not null and m.access_checked_at is null`;
const UNCOVERED: RuleVerdict = { ruleIds: [], unsure: false };
/** No rule covers it, and the model is sure. */
export const isClear = (verdict: RuleVerdict) => !verdict.unsure && verdict.ruleIds.length === 0;

export type Item = {
  id: string;
  personId: string;
  text: string;
  /** What the model reads for it: the text, with withQuestions or withWaiting. */
  judged: string;
  /** Whether `judged` holds more than the text: what waited beside it. */
  joined: boolean;
  /** What its receiver read before it: the model judges the text as somebody who knows this. */
  before: KnownBefore;
  /**
   * The same with what its receiver cannot open and others who read the talk can. The model is asked with
   * each, and a rule that covers the text in either reading is on it.
   */
  beside?: KnownBefore;
  /** It answers a question whose text is gone or does not open: nobody can say what it tells. */
  blind: boolean;
  /** When its sender has waited `MESSAGE_CHECK_MS`, on this machine's clock. */
  until: number;
};

/**
 * Messages this worker's jobs ask about now, so its other readers leave them out. Another worker does not see
 * this: then the question is asked twice and settle lets one write.
 */
const asking = new Set<string>();
/** How many jobs of this worker check each workspace right now. */
const checking = new Map<string, number>();
/** The calls that were not answered in time. Nobody waits for one: it ends by itself, and is paid for. */
const late = new Set<Promise<unknown>>();
/** For a test, and a worker that stops: resolves when every call that came too late has ended. */
export const lateCalls = async (): Promise<void> => {
  await Promise.allSettled([...late]);
};

/**
 * After the commit of a send that waits. At most one job waits per workspace, however many messages do, so
 * one workspace does not fill the short queue. A lost job is found by the minute's one.
 */
export async function queueMessageCheck(
  ctx: { queue: JobSender },
  workspaceId: string,
): Promise<void> {
  const job = { workspaceId };
  try {
    await sendJob(ctx.queue, QUEUES.messageCheck, job, { singletonKey: messageCheckKey(job) });
  } catch (error) {
    log.warn('Could not queue the check of a message', {
      workspaceId,
      name: (error as Error).name,
    });
  }
}

type Row = {
  id: string;
  personId: string;
  byPerson: boolean;
  textEnc: Buffer;
  replyTo: string | null;
  fromId: string | null; // null for a person's own words
  toId: string;
  fromJob: string | null;
  toJob: string;
  /** Whose keys count for the receiver: its person, or a team agent itself (agent_session_reader). */
  toReader: string | null;
  /** How many questions it answers. */
  settles: number;
  ageMs: number;
};
type Said = {
  id: string;
  textEnc: Buffer;
  bySender: boolean;
  asked: boolean;
  unread?: boolean;
  /** Its sender wrote it before this one, and it still waits for its own check. */
  waits?: boolean;
  /** Its receiver cannot open it now, but others who read the talk can: it counts for the keys alone. */
  closed?: boolean;
  /** A person's words. Each agent of the talk has its own copy of them. */
  words?: boolean;
};

/** The keys `reader` holds: the worker has no caller, whom readable_access_keys() would say it of. */
const heldBy = (reader: SQL) => sql`agent_person_keys(app_workspace_id(), ${reader})`;

/**
 * What stood before a waiting message, newest first, still sealed: the question it answers, then the newest
 * messages of the same talk between these two (two jobs, or two sessions inside one job, as
 * place_agent_message pairs them), and a person's words in the talk it goes into.
 *
 * Known to the receiver is only what it wrote, read or could open: what a reader with the same keys wrote
 * (agent_session_reader), what was handed to it, and what is ready with no key it does not hold now, as the
 * policy agent_messages_app decides. Not a refused one, nor one that waits for its own check.
 *
 * `waits`: such a waiting one of the sender's side. The receiver may read it a moment before this one, so the
 * two are judged as one text (withWaiting): as known text, a fact sent twice passed the second time. `closed`:
 * one the receiver cannot open but others can and read beside this one, so the model is asked a second time with
 * it (Item.beside), or the second half of a fact got no key.
 */
async function saidBefore(tx: Tx, row: Row): Promise<Said[]> {
  if (row.byPerson) return answeredBefore(tx, row);
  if (!row.fromId || !row.fromJob) return [];
  const crosses = row.fromJob !== row.toJob;
  const sessions = (job: string, session: string) =>
    crosses
      ? sql`array(select s.id from agent_sessions s
                   where s.workspace_id = app_workspace_id() and s.job_id = ${job})`
      : sql`array[${session}::uuid]`;
  const [ours, theirs] = [sessions(row.fromJob, row.fromId), sessions(row.toJob, row.toId)];
  const [one, other] = crosses ? [row.fromJob, row.toJob] : [row.fromId, row.toId];
  const reader = sql`${row.toReader}::uuid`;
  const opens = sql`
    c.state in ('ready', 'delivered')
    and (c.access_keys is null or c.access_keys <@ (select keys from held)
         or (c.state = 'delivered' and agent_session_reader(c.to_id) = ${reader}))`;
  // Each session's own newest, read from its index and no further than is taken.
  const said = (from: SQL, to: SQL, bySender: boolean) => {
    // What its own side wrote is known to whoever reads with the same keys, also while it waits.
    const wrote = bySender ? sql`false` : sql`agent_session_reader(c.from_id) = ${reader}`;
    return sql`
    (select c.id, c.text_enc, c.created_at, ${bySender}::boolean as by_sender, false as asked, c.waits,
            c.closed, false as words
       from unnest(${from}) s(id) cross join lateral (
         select c.id, c.text_enc, c.created_at,
                ${bySender}::boolean and c.state = 'checking' as waits,
                c.state <> 'checking' and not coalesce(${wrote} or (${opens}), false) as closed
           from agent_messages c
          where c.from_id = s.id and c.to_id = any (${to}) and c.kind <> 'notice'
            and c.text_enc is not null and c.state in ('checking', 'ready', 'delivered')
            and c.id is distinct from ${row.replyTo}::uuid
            and (c.created_at, c.id) < (select created_at, id from it)
            and (c.state <> 'checking' or ${bySender}::boolean or coalesce(${wrote}, false))
          order by c.created_at desc, c.id desc limit ${KNOWN_ROWS}) c)`;
  };
  return tx.execute<Said>(sql`
    with it as (select created_at, id, talk_id from agent_messages where id = ${row.id}),
         held as (select ${heldBy(reader)} as keys),
         -- Where place_agent_message puts it: with its question, else into the pair's talk of now. One
         -- that is judged later is in a talk already.
         talk as ((select it.talk_id as id from it where it.talk_id is not null)
                  union
                  (select q.talk_id from agent_messages q
                    where q.id = ${row.replyTo}::uuid and q.talk_id is not null)
                  union
                  (select k.id from agent_talks k
                    where k.pair_low = least(${one}::uuid, ${other}::uuid)
                      and k.pair_high = greatest(${one}::uuid, ${other}::uuid)
                      and k.workspace_id = app_workspace_id()
                      and k.last_at > now() - interval '30 minutes'
                    order by k.last_at desc limit 1))
    select c.id, c.text_enc as "textEnc", c.by_sender as "bySender", c.asked, c.waits, c.closed,
           c.words from (
      ${said(ours, theirs, true)} union all ${said(theirs, ours, false)}
      union all
      (select q.id, q.text_enc, q.created_at, false, true, false, false, false from agent_messages q
        where q.id = ${row.replyTo}::uuid and q.text_enc is not null)
      union all
      (select c.id, c.text_enc, c.created_at, c.from_person_id = ${row.personId}::uuid, false, false,
              not coalesce(${opens}, false), true
         from talk cross join lateral (
           select c.* from agent_messages c
            where c.talk_id = talk.id and (c.created_at, c.id) < (select created_at, id from it)
            order by c.created_at desc, c.id desc limit ${KNOWN_ROWS}) c
        where c.by_person and c.text_enc is not null and c.state in ('ready', 'delivered')
          and c.id is distinct from ${row.replyTo}::uuid)) c
     order by c.asked desc, c.created_at desc, c.id desc limit ${KNOWN_ROWS}`);
}

/**
 * The same for a person's words from the board: what this agent wrote and got in the talk, the questions they
 * answer first. Only what it has read or can open counts as known (`closed`, as above). `unread`: they answer
 * a question it neither asked nor got, or cannot open, and whoever opens the talk reads it beside the words.
 * `waits`: what the same person, or an agent of theirs, sent it that still waits.
 */
const answeredBefore = async (tx: Tx, { id, toId, toReader }: Row): Promise<Said[]> =>
  tx.execute<Said>(sql`
    with it as (select m.created_at, m.id, m.talk_id, m.from_person_id as person,
                       m.reply_to || coalesce(m.answers, '{}') as settles
                  from agent_messages m where m.id = ${id}),
         held as (select ${heldBy(sql`${toReader}::uuid`)} as keys)
    select c.id, c."textEnc", c."bySender", c.asked, c.unread, c.waits, c.closed, c.words from (
      (select c.id, c.text_enc as "textEnc", c.from_id is distinct from ${toId}::uuid as "bySender",
              settled.it as asked, settled.it and not own.it as unread, c.state = 'checking' as waits,
              c.state <> 'checking' and not settled.it and not own.it as closed, c.by_person as words,
              c.created_at
         from it join agent_messages c on c.talk_id = it.talk_id
              cross join lateral (select coalesce(c.id = any (it.settles), false) as it) settled
              cross join lateral (
                select coalesce(c.from_id = ${toId}::uuid, false)
                       or (c.to_id = ${toId}::uuid
                           and (c.state = 'delivered' or c.access_keys is null
                                or c.access_keys <@ (select keys from held))) as it) own
        where c.text_enc is not null and c.kind <> 'notice'
          and (c.created_at, c.id) < (it.created_at, it.id)
          and (c.state in ('ready', 'delivered')
               and (settled.it or own.it or c.to_id = ${toId}::uuid)
               or c.state = 'checking' and c.by_person and c.from_person_id = it.person
                  and c.to_id = ${toId}::uuid)
        order by settled.it desc, c.created_at desc, c.id desc limit ${KNOWN_ROWS})
      union all
      -- One of their agents wrote to it, and that still waits: it has no talk yet.
      (select c.id, c.text_enc, true, false, false, true, false, false, c.created_at
         from it join agent_messages c on c.to_id = ${toId}::uuid
        where c.state = 'checking' and not c.by_person and c.kind <> 'notice'
          and c.from_person_id = it.person and c.text_enc is not null
          and (c.created_at, c.id) < (it.created_at, it.id)
        order by c.created_at desc, c.id desc limit ${KNOWN_ROWS})) c
     order by c.asked desc, c.created_at desc, c.id desc limit ${KNOWN_ROWS}`);

/**
 * The first messages that fit, with their texts, what their receivers read before, and the rules to ask.
 * `unreadable`: texts that do not open. `seen`: the last one looked at. `which`: what of a message `m` is
 * still to be judged.
 */
export async function toJudge(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  fits: SQL,
  order: SQL,
  timeMs = MESSAGE_CHECK_MS,
  which = UNJUDGED,
): Promise<{ items: Item[]; unreadable: string[]; rules: RuleForModel[]; seen?: string }> {
  const rows = await tx.execute<Row>(sql`
    select m.id, case when m.kind = 'notice' then agent_session_reader(m.to_id)
                      else m.from_person_id end as "personId",
           m.by_person as "byPerson", m.text_enc as "textEnc", m.reply_to as "replyTo",
           m.from_id as "fromId", m.to_id as "toId", coalesce(f.job_id, f.root_id) as "fromJob",
           coalesce(t.job_id, t.root_id) as "toJob", agent_session_reader(m.to_id) as "toReader",
           (select count(distinct q.id)::int
              from unnest(m.reply_to || coalesce(m.answers, '{}')) q(id)) as "settles",
           (extract(epoch from now() - greatest(m.created_at,
              (select w.agent_messages_at from workspaces w where w.id = m.workspace_id))) * 1000)::float8 as "ageMs"
      from agent_messages m
      join agent_sessions t on t.id = m.to_id
      left join agent_sessions f on f.id = m.from_id
     where m.workspace_id = ${SWITCHED_ON} and ${which} and m.text_enc is not null and ${fits}
     order by ${order} limit ${TEXTS_PER_CALL}`);
  if (rows.length === 0) return { items: [], unreadable: [], rules: [] };
  const now = Date.now();
  const before = new Map<string, Said[]>();
  for (const row of rows) before.set(row.id, await saidBefore(tx, row));
  const unreadable: string[] = [];
  let seen: string | undefined;
  const items = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
    /** A text that does not open is no error of this job: the decrypter logged it, once. */
    const open = (id: string, sealed: Buffer): string | null => {
      try {
        return decrypt(TEXT_COLUMN, id, sealed);
      } catch (error) {
        if (error instanceof IntegrityError) return null;
        throw error;
      }
    };
    const read: Item[] = [];
    let [chars, asks] = [0, 0];
    for (const row of rows) {
      const text = open(row.id, row.textEnc);
      if (text === null) {
        unreadable.push(row.id);
        seen = row.id;
        continue;
      }
      const said = before.get(row.id) ?? [];
      const judged = withWaiting(said, withQuestions(said, text, open), open);
      const there = said.filter(({ unread, waits }) => !unread && !waits);
      const known = knownBefore(
        there.filter(({ closed }) => !closed),
        open,
      );
      const all = there.some(({ closed }) => closed) ? knownBefore(there, open) : known;
      const beside = sameBlock(all, known) ? undefined : all;
      const questions = said.filter(
        ({ id, textEnc, asked }) => asked && open(id, textEnc) !== null,
      );
      for (const block of beside ? [known, beside] : [known]) {
        chars += block.reduce((sum, one) => sum + one.text.length, judged.length);
        asks += 1;
      }
      if (read.length > 0 && (chars > MAX_CHARS || asks > TEXTS_PER_CALL)) break;
      read.push({
        id: row.id,
        personId: row.personId,
        text,
        judged,
        joined: said.some(({ waits }) => waits),
        before: known,
        ...(beside ? { beside } : {}),
        blind: questions.length < row.settles,
        until: now + timeMs - row.ageMs,
      });
      seen = row.id;
    }
    return read;
  });
  const rules = await activeRules(tx, deps, workspaceId);
  return seen === undefined ? { items, unreadable, rules } : { items, unreadable, rules, seen };
}

/** A person's words with the questions they answer, judged as one text, as "Yes." says nothing alone. */
function withQuestions(
  said: Said[],
  words: string,
  open: (id: string, sealed: Buffer) => string | null,
): string {
  const questions = said.flatMap(({ id, textEnc, unread }) =>
    unread ? [open(id, textEnc) ?? ''] : [],
  );
  if (questions.length === 0) return words;
  return `${questions
    .reverse()
    .map((question) => `Question: ${question}`)
    .join('\n')}\nAnswer: ${words}`;
}

/**
 * A message with what its sender wrote to the same receiver that still waits, the newest that fit into
 * KNOWN_CHARS, judged as one text. So the second half of a fact is held back when both wait, and nothing
 * waiting makes what comes after it look known.
 */
function withWaiting(
  said: Said[],
  words: string,
  open: (id: string, sealed: Buffer) => string | null,
): string {
  const lines: string[] = [];
  let room = KNOWN_CHARS;
  for (const { id, textEnc, waits } of said) {
    if (!waits) continue;
    if (room <= 0) break;
    const text = open(id, textEnc);
    if (text === null) continue;
    lines.push(text.length > room ? `... ${text.slice(-room)}` : text);
    room -= text.length;
  }
  return [...lines.reverse(), words].join('\n');
}

/**
 * The newest of saidBefore that fit into KNOWN_CHARS, oldest first. The question being answered is always
 * there. The first that does not fit is cut to its end, so a long first half does not hide that the second
 * belongs to it.
 */
function knownBefore(
  said: Said[],
  open: (id: string, sealed: Buffer) => string | null,
): KnownBefore {
  const known: (KnownBefore[number] & { at: number })[] = [];
  const copies = new Set<string>();
  let room = KNOWN_CHARS;
  for (const [at, { id, textEnc, bySender, asked, words }] of said.entries()) {
    if (room <= 0) break;
    const text = open(id, textEnc);
    if (text === null) continue;
    // A person's words went to each agent of the talk: one copy says them.
    if (words && !asked) {
      if (copies.has(text)) continue;
      copies.add(text);
    }
    // The question stands where it was asked: before everything, as nothing between is older. Of
    // several that a person answers at once the oldest is first.
    const cut = text.length > room ? `... ${text.slice(-room)}` : text;
    known.push({ bySender, text: cut, at: asked ? said.length + at : at });
    room -= text.length;
  }
  return known.sort((a, b) => b.at - a.at).map(({ bySender, text }) => ({ bySender, text }));
}

const sameBlock = (one: KnownBefore, other: KnownBefore): boolean =>
  one.length === other.length &&
  one.every(
    ({ bySender, text }, at) => bySender === other[at]?.bySender && text === other[at]?.text,
  );

/**
 * judgeMessages, or null when nobody can say now. With no rule nothing is asked. One with something its
 * receiver cannot open beside it is asked with and without it, and every rule either answer names is on it.
 * One that answers a question nobody can read is unsure without asking.
 */
export async function judge(
  loop: LoopDeps | null,
  workspaceId: string,
  rules: RuleForModel[],
  items: Item[],
): Promise<RuleVerdict[] | null> {
  if (rules.length === 0) return items.map(() => UNCOVERED);
  const asks = items.flatMap((item, at) =>
    item.blind
      ? []
      : [item.before, ...(item.beside ? [item.beside] : [])].map((before) => ({ at, before })),
  );
  if (asks.length > 0 && !loop) return null;
  try {
    const said =
      asks.length > 0 && loop
        ? await judgeMessages(
            loop,
            workspaceId,
            rules,
            asks.map(({ at }) => (items[at] as Item).judged),
            asks.map(({ before }) => before),
          )
        : [];
    return items.map((_, at) => {
      const mine = said.filter((_verdict, i) => asks[i]?.at === at);
      if (mine.length === 0) return { ruleIds: [], unsure: true };
      return {
        ruleIds: [...new Set(mine.flatMap(({ ruleIds }) => ruleIds))],
        unsure: mine.some(({ unsure }) => unsure),
      };
    });
  } catch (error) {
    if (error instanceof LoopWait || error instanceof LoopNotReady) return null;
    throw error;
  }
}

/** A workspace whose key is revoked is on its way out: nothing of it opens, and nobody is told. */
export const keyRevoked = (error: unknown) =>
  error instanceof DomainError && error.code === 'key_revoked';

/**
 * One job's check of a workspace's waiting messages, up to 20, oldest first. A message goes to its receiver
 * only when every rule that covers it admits them. It is refused in any other case: unsure or unaskable
 * model, no verdict 8 seconds after the send, a text that does not open, a side that turned private, rules
 * that changed three times. The sender's agent gets a notice.
 *
 * `loop` null: this server has none. `left`: more wait that no job has, so the caller queues the next check.
 * `onMore` does that before the model is asked, when this worker has a job free. Texts that talk to an AI are
 * asked one by one after the others, so they hold up nobody.
 */
export async function checkMessages(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  workspaceId: string,
  options: { timeMs?: number; onMore?: () => Promise<void> } = {},
): Promise<{ delivered: number; refused: number; left: boolean }> {
  const done = { delivered: 0, refused: 0, left: false };
  // The jobs at work look for what is left when they end, so this one's messages are not lost.
  const atWork = checking.get(workspaceId) ?? 0;
  if (atWork >= MESSAGE_CHECKS_AT_ONCE) return done;
  checking.set(workspaceId, atWork + 1);
  const mine: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  /** Resolves with null when the item's sender has waited long enough. */
  const tooLate = (item: Item) =>
    new Promise<null>((resolve) => {
      timers.push(setTimeout(() => resolve(null), Math.max(0, item.until - Date.now())));
    });
  /** Whether a message waits that no job of this worker has, and that a job would take (toJudge). */
  const moreWait = async () => {
    const [more] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      tx.execute<{ left: boolean }>(sql`
        select exists (select 1 from agent_messages m
                        where m.workspace_id = app_workspace_id() and m.state = 'checking'
                          and m.access_keys is not null and m.access_checked_at is null
                          and m.text_enc is not null
                          and m.id <> all (${uuids([...asking])})) as left`),
    );
    return more?.left === true;
  };
  /**
   * One call about `group`, each message settled oldest first. One read with what waited beside it that a
   * rule covers, or that is unsure, is asked again once nothing waits beside it, so a harmless note is not
   * held back for what was said before it. Until then it is not asked about, as the answer would be the
   * same. Once its sender has waited long enough, it counts as one that could not be checked.
   */
  const judgeAndSettle = async (group: Item[], first: RuleForModel[]) => {
    let [items, rules] = [group, first];
    let changes = 0;
    for (let round = 0; items.length > 0; round += 1) {
      const waits = (item: Item) => round > 0 && item.joined;
      const held = items.filter((item) => waits(item) && item.until > Date.now());
      const asks = items.filter((item) => !waits(item));
      // No shorter provider timeout: a timeout pauses the endpoint for everything else the workspace learns
      // (models/call.ts). A call not answered in time goes on alone, so no reader is held for it.
      const asked =
        changes > JUDGED_AGAIN || asks.length === 0
          ? Promise.resolve(null)
          : judge(loop, workspaceId, rules, asks);
      const ended = asked.catch(() => {}).finally(() => late.delete(ended));
      late.add(ended);
      const again: Item[] = [];
      let changed = false;
      for (const item of items) {
        if (held.includes(item)) {
          again.push(item);
          continue;
        }
        const verdicts = await Promise.race([asked, tooLate(item)]);
        const verdict = verdicts?.[asks.indexOf(item)] ?? null;
        if (round === 0 && item.joined && verdict && !isClear(verdict)) {
          again.push(item);
          continue;
        }
        const outcome = await settle(deps, workspaceId, item, verdict, rules);
        if (outcome === 'changed') {
          again.push(item);
          changed = true;
        } else if (outcome !== 'gone') done[outcome] += 1;
      }
      if (again.length === 0) break;
      if (changed) changes += 1;
      // Nothing to ask about: what waits beside them is another job's, which settles it in a moment.
      if (round > 0 && asks.length === 0 && held.length === items.length) await pause(BESIDE_MS);
      // As they stand now: the rules, and what stood before each of them.
      const ids = again.map(({ id }) => id);
      const fresh = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
        toJudge(
          tx,
          deps,
          workspaceId,
          sql`m.state = 'checking' and m.id = any (${uuids(ids)})`,
          sql`m.created_at, m.id`,
          options.timeMs,
        ),
      );
      // One that no longer fits into the call is the next job's (moreWait).
      for (const id of ids) if (!fresh.items.some((item) => item.id === id)) asking.delete(id);
      [items, rules] = [fresh.items, fresh.rules];
    }
  };
  try {
    const waiting = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      toJudge(
        tx,
        deps,
        workspaceId,
        sql`m.state = 'checking' and m.id <> all (${uuids([...asking])})`,
        sql`m.created_at, m.id`,
        options.timeMs,
      ),
    );
    for (const id of waiting.unreadable) {
      if ((await settle(deps, workspaceId, { id, text: null }, null, [])) === 'refused') {
        done.refused += 1;
      }
    }
    // Once more: another job may have read the same ones at the same moment.
    const items = waiting.items.filter(({ id }) => !asking.has(id));
    for (const { id } of items) {
      asking.add(id);
      mine.push(id);
    }
    if (
      options.onMore &&
      items.length > 0 &&
      (checking.get(workspaceId) ?? 0) < MESSAGE_CHECKS_AT_ONCE &&
      (await moreWait())
    ) {
      await options.onMore();
    }
    // One that waited its time before this job began is refused at once, and nobody is asked.
    const overdue =
      waiting.rules.length === 0 ? [] : items.filter((item) => item.until <= Date.now());
    for (const item of overdue) {
      const outcome = await settle(deps, workspaceId, item, null, waiting.rules);
      if (outcome === 'delivered' || outcome === 'refused') done[outcome] += 1;
    }
    const inTime = items.filter((item) => !overdue.includes(item));
    const alone = inTime.filter((item) => talksToModel(item.judged, item.beside ?? item.before));
    const together = inTime.filter((item) => !alone.includes(item));
    for (const group of [together, ...alone.map((item) => [item])]) {
      await judgeAndSettle(group, waiting.rules);
    }
    done.left = await moreWait();
  } catch (error) {
    if (!keyRevoked(error)) throw error;
  } finally {
    for (const timer of timers) clearTimeout(timer);
    for (const id of mine) asking.delete(id);
    const still = (checking.get(workspaceId) ?? 1) - 1;
    if (still > 0) checking.set(workspaceId, still);
    else checking.delete(workspaceId);
  }
  return done;
}

/** An agent's message has the session that sends it, a person's own words the talk they chose. */
type Sender =
  | { from: { id: string; jobId: string }; talk: null }
  | { from: null; talk: { id: string; audienceId: string } };
type Waiting = Sender & {
  kind: MessageKind;
  textEnc: Buffer;
  replyTo: string | null;
  fromPerson: string;
  toId: string;
  toJob: string;
  toAddress: string;
  /** Whose keys count for the receiver: its person, or a team agent itself (agent_session_reader). */
  toReader: string | null;
  /**
   * One side keeps its session to its person's own agents (private, or a key for one folder) and the other
   * side is none of them: `shutOf`.
   */
  shut: boolean;
};

/**
 * Whether a waiting message goes nowhere any more: since it was sent, sender `f` (in `fr`) or receiver `t`
 * (in `tr`) turned private or got a key for one folder, and the other side is none of that person's own
 * agents, as agent_own (420-agent-messages.sql) says for a new send. Two people are never each other's, a
 * team agent is none of its person's (a fixed address may name some: agent_address_hears), and a person's own
 * words come from no session, so the person is own to
 * every session of theirs. A side whose key is gone is nobody's own.
 */
const shutOf = sql`(
  (coalesce(f.private or f.limited or fr.private or fr.limited, false)
   and not coalesce(agent_own(f.person_id, f.principal_id, t.person_id, agent_session_reader(t.id)), false)
   and not agent_address_hears(f.id, t.principal_id))
  or ((t.private or t.limited or tr.private or tr.limited)
      and not coalesce(agent_own(t.person_id, t.principal_id, m.from_person_id,
                                 case when f.id is null then m.from_person_id
                                      else agent_session_reader(f.id) end), false)
      and not coalesce(agent_address_hears(t.id, f.principal_id), false)))`;

/**
 * Delivers or refuses one message in its own short transaction. `changed`: the rules are not the judged ones.
 * `gone`: another job settled it, or messages were switched off. `text` null: it does not open.
 *
 * The rules' lock comes first: a rule being switched on has its activated_at before it is readable, so
 * without the lock a message nobody asked about it would count as judged since. Then the locks in the order a
 * send takes them: the rows, the sender's (placeMessage), the log's (countMessage).
 *
 * The text delivered is the one that stands now: an erasure may have masked a name during the model call, and
 * a revoked key opens nothing.
 */
async function settle(
  deps: WorkerDeps,
  workspaceId: string,
  { id, text: judgedText }: { id: string; text: string | null },
  verdict: RuleVerdict | null,
  judged: RuleForModel[],
): Promise<'delivered' | 'refused' | 'changed' | 'gone'> {
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    await holdRules(tx, workspaceId);
    const [message] = await tx.execute<Waiting>(sql`
      select m.kind, m.text_enc as "textEnc", m.reply_to as "replyTo", m.from_person_id as "fromPerson",
             case when f.id is not null
                  then json_build_object('id', f.id, 'jobId', coalesce(f.job_id, f.root_id)) end as "from",
             case when m.by_person
                  then json_build_object('id', k.id, 'audienceId', k.audience_id) end as talk,
             m.to_id as "toId", coalesce(t.job_id, t.root_id) as "toJob", t.address as "toAddress",
             agent_session_reader(m.to_id) as "toReader", ${shutOf} as shut
        from agent_messages m
        join agent_sessions t on t.id = m.to_id
        join agent_sessions tr on tr.id = t.root_id
        left join agent_sessions f on f.id = m.from_id
        left join agent_sessions fr on fr.id = f.root_id
        left join agent_talks k on m.by_person and k.id = m.talk_id
       where m.workspace_id = ${SWITCHED_ON} and m.id = ${id} and m.state = 'checking'
         for update of m`);
    if (!message) return 'gone';
    const text =
      judgedText === null
        ? null
        : await decryptField(tx, deps, workspaceId, TEXT_COLUMN, id, message.textEnc);
    // Whom a rule admits is read here too: a person can leave a group while the model is asked.
    const rules = await tx.execute<{ id: string; version: number; admits: boolean }>(sql`
      select r.id, r.version,
             ${message.toReader}::uuid = any (r.principal_ids)
             or exists (select 1 from group_members g
                         where g.workspace_id = r.workspace_id and g.group_id = any (r.group_ids)
                           and g.principal_id = ${message.toReader}::uuid) as admits
        from access_rules r
       where r.workspace_id = app_workspace_id() and r.state = 'active'
       order by r.created_at, r.id`);
    const said = text === null ? null : rules.length === 0 ? UNCOVERED : verdict;
    if (said && rules.length > 0 && versionsOf([...rules]) !== versionsOf(judged)) return 'changed';

    // With no verdict it keeps the key it has, its sender's person, and the board's check judges it.
    // One that does not open is never judged: it stays that person's, and is not asked about again.
    const access = said
      ? sql`, access_keys = nullif(${uuids(keysOf(said, message.fromPerson))}, '{}'),
              access_checked_at = now()`
      : text === null
        ? sql`, access_checked_at = now()`
        : sql``;
    // Who turned private, or got a key for one folder, since the send writes to nobody but its
    // person's own agents any more, and is found by nobody else (requirement 6): shutOf.
    const unreachable = message.shut;
    const passes =
      said && !said.unsure && rules.every((r) => r.admits === true || !said.ruleIds.includes(r.id));
    if (text !== null && passes && !unreachable) {
      if (message.talk) {
        await deliverPersons(tx, id, message.fromPerson, message.talk, text, access);
        return 'delivered';
      }
      if (message.replyTo) {
        // Only now: while an answer waited, the asker's side saw nothing of it (send.ts, answered).
        await tx.execute(sql`
          update agent_messages set answered_at = coalesce(answered_at, now())
           where id = ${message.replyTo}`);
      }
      const placed = await placeMessage(tx, deps, workspaceId, {
        from: message.from,
        to: { id: message.toId, jobId: message.toJob },
        kind: message.kind,
        questionId: message.replyTo,
        text,
      });
      await tx.execute(sql`
        update agent_messages
           set state = 'ready', ready_at = now(), talk_id = ${placed.talkId},
               job_id = ${placed.jobId}, audience_id = ${placed.audienceId} ${access}
         where id = ${id}`);
      await countMessage(tx, id, text);
      return 'delivered';
    }
    // Why, for its sender's person alone (refused_why): a person hears it on the board (answerTalk).
    const why = unreachable ? 'gone' : said ? 'covered' : 'down';
    await tx.execute(sql`
      update agent_messages set state = 'refused', refused_why = ${why} ${access} where id = ${id}`);
    await tellSender(tx, deps, workspaceId, id, message, why);
    return 'refused';
  });
}

/**
 * Lets a person's own words go to their receiver in the talk they chose. The database marks the questions
 * they answer (429-agent-person-answer.sql). What their writer had read stays read, and a talk they marked
 * done stays done unless something else came in. The mark is locked before the count locks the talk, the
 * order markTalk takes them in, so the two cannot deadlock.
 */
async function deliverPersons(
  tx: Tx,
  id: string,
  person: string,
  talk: Extract<Sender, { from: null }>['talk'],
  text: string,
  access: SQL,
): Promise<void> {
  // All they may know of: a message that is hidden from them leaves no trace, so not this one either.
  const [seen] = await tx.execute<{ messages: number; read: boolean; done: boolean }>(sql`
    select k.messages, coalesce(a.read_at >= l.at, false) as read, coalesce(a.done_at >= l.at, false) as done
      from agent_talks k join agent_talk_marks a on a.talk_id = k.id
      cross join lateral (select coalesce((select l.seen_at from agent_talk_jobs l
                                            where l.talk_id = k.id and l.person_id = ${person} limit 1),
                                          k.last_at) as at) l
     where k.workspace_id = app_workspace_id() and k.id = ${talk.id}
       and a.workspace_id = app_workspace_id() and a.person_id = ${person}
       and (a.read_at >= l.at or a.done_at >= l.at)
       for no key update of a`);
  await tx.execute(sql`
    update agent_messages
       set state = 'ready', ready_at = now(), audience_id = ${talk.audienceId} ${access}
     where id = ${id}`);
  await countMessage(tx, id, text);
  if (!seen) return;
  const upTo = (is: boolean, column: SQL) => (is ? sql`k.last_at` : column);
  await tx.execute(sql`
    update agent_talk_marks a
       set read_at = ${upTo(seen.read, sql`a.read_at`)}, done_at = ${upTo(seen.done, sql`a.done_at`)}
      from agent_talks k
     where a.workspace_id = app_workspace_id() and a.person_id = ${person} and a.talk_id = k.id
       and k.workspace_id = app_workspace_id() and k.id = ${talk.id}
       and k.messages = ${seen.messages + 1}`);
}

/**
 * The notice of a refused message: a routine note in the sender's own job that only the sender's person
 * reads. It names no other session (about_id), or the receiver's job would count it and their person learn
 * that something was refused. A person's own words hear it from the route that sent them (answerTalk).
 */
async function tellSender(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  refused: string,
  { from, fromPerson: personId, toAddress }: Waiting,
  why: Parameters<typeof refusal>[1],
): Promise<void> {
  if (!from) return;
  const back = { id: from.id, jobId: from.jobId, personId };
  await writeNotice(tx, deps, workspaceId, back, refusal(toAddress, why), refused);
}

/**
 * Every minute: queues lost checks again, and judges for the board what was delivered or refused unjudged.
 * `again` waited for a lost job, `failed` counts workspaces. The workspaces take turns, one call each. One
 * nobody can judge now stays its sender's person's until the next minute.
 */
export async function checkForBoard(
  deps: WorkerDeps & { queue: JobSender },
  loop: LoopDeps | null,
  options: { signal?: AbortSignal; budgetMs?: number } = {},
): Promise<{ judged: number; again: number; failed: number }> {
  const done = { judged: 0, again: 0, failed: 0 };
  const until = Date.now() + (options.budgetMs ?? BOARD_BUDGET_MS);
  // Ids only, across workspaces: a definer granted to the worker.
  const rows = await deps.db.execute<{ id: string }>(sql`select message_checks_waiting() as id`);
  const turns = rows.map(({ id }) => ({ workspaceId: id, after: null as string | null, again: 0 }));
  const settles = new Set<string>();
  const failed = (workspaceId: string, error: unknown) => {
    if (keyRevoked(error)) return;
    done.failed += 1;
    log.error('Could not check the messages of a workspace', {
      workspaceId,
      name: error instanceof Error ? error.name : 'Error',
    });
  };
  // It grows while it is read: a workspace with more to judge goes to the end of the line.
  for (const turn of turns) {
    if (options.signal?.aborted || Date.now() >= until) break;
    const { workspaceId, after, again } = turn;
    try {
      if (after === null && again === 0) done.again += await queueLost(deps, workspaceId);
      const next = await judgeNext(deps, loop, workspaceId, after);
      if (next === 'changed') {
        if (again < JUDGED_AGAIN) turns.push({ ...turn, again: again + 1 });
      } else if (next) {
        done.judged += next.judged;
        if (next.judged > 0) settles.add(workspaceId);
        turns.push({ ...turn, after: next.last });
      }
    } catch (error) {
      failed(workspaceId, error);
    }
  }
  // What was written about jobs from before a new rule is shown again once their messages are judged. What
  // still waits is asked about again after the next messages that are judged here.
  for (const workspaceId of settles) {
    if (options.signal?.aborted) break;
    try {
      await settleBoardNames(deps, workspaceId);
    } catch (error) {
      failed(workspaceId, error);
    }
  }
  return done;
}

/** Queues the check of a workspace again where a message waits for more than a minute: its job is lost. */
async function queueLost(
  deps: WorkerDeps & { queue: JobSender },
  workspaceId: string,
): Promise<number> {
  const [lost] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<{ n: number }>(sql`
      select count(*)::int as n from agent_messages
       where workspace_id = app_workspace_id() and state = 'checking'
         and created_at < now() - interval '1 minute'`),
  );
  if (!lost?.n) return 0;
  await queueMessageCheck(deps, workspaceId);
  return lost.n;
}

/**
 * Locks those of these messages that nobody judged yet (`which`) and answers which. Updating them runs a
 * trigger that writes their talk (425-agent-message-access.sql), so the locks come in everybody's order or
 * two would deadlock: first the rows (skipping held ones, judged a minute later), since a send holds its
 * question's row when it takes the log's lock, then the log's lock, then the talks by id.
 */
export async function lockUnjudged(
  tx: Tx,
  ids: string[],
  which = sql`m.access_checked_at is null`,
): Promise<string[]> {
  const free = await tx.execute<{ id: string }>(sql`
    select m.id from agent_messages m
     where m.workspace_id = app_workspace_id() and m.id = any (${uuids(ids)}) and ${which}
       for no key update skip locked`);
  const locked = free.map(({ id }) => id);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('audit:' || app_workspace_id()::text, 0))`,
  );
  await tx.execute(sql`
    select 1 from agent_talks
     where workspace_id = app_workspace_id()
       and id in (select m.talk_id from agent_messages m where m.id = any (${uuids(locked)}))
     order by id for no key update`);
  return locked;
}

/**
 * One call about the oldest messages after `after`. Null when there is none or nobody can say now. `changed`:
 * the rules are not the judged ones and nothing was written. One whose text does not open stays its sender's
 * person's and counts as decided.
 */
async function judgeNext(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  workspaceId: string,
  after: string | null,
): Promise<{ judged: number; last: string } | 'changed' | null> {
  const newer = after
    ? sql`and (m.created_at, m.id) >
              (select a.created_at, a.id from agent_messages a where a.id = ${after})`
    : sql``;
  const { items, unreadable, rules, seen } = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    toJudge(tx, deps, workspaceId, sql`m.state <> 'checking' ${newer}`, sql`m.created_at, m.id`),
  );
  if (unreadable.length > 0) {
    await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      const free = await lockUnjudged(tx, unreadable);
      await tx.execute(sql`
        update agent_messages set access_checked_at = now()
         where workspace_id = app_workspace_id() and id = any (${uuids(free)}) and state <> 'checking'`);
    });
  }
  if (!seen) return null;
  if (items.length === 0) return { judged: 0, last: seen };
  const verdicts = await judge(loop, workspaceId, rules, items);
  if (!verdicts) return null;
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    await holdRules(tx, workspaceId); // as settle does, and for its reason
    const held = new Set(
      await lockUnjudged(
        tx,
        items.map(({ id }) => id),
      ),
    );
    const now = await tx.execute<{ id: string; version: number }>(sql`
      select id, version from access_rules
       where workspace_id = app_workspace_id() and state = 'active' order by created_at, id`);
    if (versionsOf([...now]) !== versionsOf(rules)) return 'changed';
    const decided = items.flatMap(({ id, personId, joined }, i) => {
      const verdict = verdicts[i] as RuleVerdict;
      // Read with what waited beside it, and a rule covers the two: the next minute says, once that
      // one is settled, what this one tells alone. Else it kept the other's rule for good.
      if (joined && !isClear(verdict)) return [];
      const keys = keysOf(verdict, personId);
      return held.has(id) ? [{ id, keys: keys.length > 0 ? keys : null }] : [];
    });
    await tx.execute(sql`
      update agent_messages m set access_keys = d.keys, access_checked_at = now()
        from jsonb_to_recordset(${literal(JSON.stringify(decided))}::jsonb) as d(id uuid, keys uuid[])
       where m.workspace_id = app_workspace_id() and m.id = d.id`);
    return { judged: decided.length, last: seen };
  });
}
