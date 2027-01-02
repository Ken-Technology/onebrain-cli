import {
  type JobSender,
  log,
  type MessageSummaryJob,
  messageSummaryKey,
  QUEUES,
  sendJob,
} from '@onebrain/core';
import { LoopNotReady, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { holdRules } from '../access-rules/lock.ts';
import { encryptField, IntegrityError, withFieldDecrypter } from '../crypto/fields.ts';
import { pgErrorCode } from '../errors.ts';
import { onlyOnce } from '../loop/in-flight.ts';
import { uuids } from '../loop/uuids.ts';
import { assertCanCall, callModel } from '../models/call.ts';
import { BadAnswer, LoopWait } from '../models/errors.ts';
import type { LoopDeps, WorkerDeps } from '../types.ts';
import type { BoardPart, TalkState } from './board-types.ts';
import { tellClaim, tellClash, tellOverdue } from './overdue.ts';
import { TEXT_COLUMN } from './send.ts';
import { BRIEF_COLUMN, isNews, type SealedBrief, sentenceOf } from './summarize.ts';
import {
  BRIEF_PROMPT,
  BriefAnswer,
  briefContent,
  briefWords,
  JOB_PROMPT,
  JobAnswer,
  type JobWords,
  jobContent,
  jobName,
  jobWords,
  requestOf,
  type Shown,
  stateOf,
  TALK_PROMPT,
  TalkAnswer,
  type TalkMessage,
  talkContent,
  talkWords,
} from './summary-words.ts';
import { wordsOf } from './talks.ts';
import type { MessageKind } from './types.ts';

// The board's sentences. The loop's role may not read messages and only the loop may call a model: the worker
// reads, the loop asks with no transaction open, the worker writes. No audit event: the usage row records the
// call.

/** Whether an erasure is open, or ended since then: what was read may hold what it took away. */
const erasing = (since: SQL): SQL => sql`exists (
  select 1 from erasures where workspace_id = app_workspace_id()
     and (state in ('queued', 'running') or finished_at >= ${since}))`;
/** Whether a call may go out now: nothing is paid for that could not be written. */
const mayAsk = sql`not ${erasing(sql`now()`)}
  and exists (select 1 from workspaces where id = app_workspace_id() and agent_messages)`;
/** A message `m` with its text. */
const withText = sql`m.workspace_id = app_workspace_id() and m.state in ('ready', 'delivered')
  and m.text_enc is not null`;
/** A talk `k` that is quiet, and a job `j` whose top session is `s` (428-agent-summaries.sql). */
const talkIsDue = sql`k.workspace_id = app_workspace_id() and k.unsummarized > 0 and agent_talk_due(k)`;
const jobIsDue = sql`j.workspace_id = app_workspace_id() and j.unsummarized > 0 and agent_job_due(j, s)`;
/** Whether what was written about talk `k` may go to this reader, null for everybody. */
const isTold = (reader: string | null): SQL =>
  reader === null
    ? sql`agent_talk_told(null, k.person_ids, k.summarized_at)`
    : sql`agent_talk_tells(k, ${reader}::uuid)`;

/**
 * Every minute: what is due for unanswered questions, then a job per due summary. The first needs no model,
 * so it works with the loop off.
 */
export async function queueMessageSummaries(
  deps: WorkerDeps & { queue: JobSender },
  loop: LoopDeps | null,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<{ unanswered: number; sent: number; failed: number }> {
  const report = { unanswered: 0, sent: 0, failed: 0 };
  const waiting = await deps.db.execute<{ id: string; asks: boolean; due: boolean }>(
    sql`select id, asks, due from message_summaries_waiting()`,
  );
  for (const { id: workspaceId, asks, due } of waiting) {
    if (options.signal?.aborted) break;
    try {
      if (asks) report.unanswered += await tellOverdue(deps, workspaceId);
      // A talk whose question went on is due for a new sentence.
      if (!loop || (!due && !asks)) continue;
      await assertCanCall(loop, workspaceId);
      for (const job of await dueSummaries(deps, workspaceId)) {
        const key = { singletonKey: messageSummaryKey(job) };
        if (await sendJob(deps.queue, QUEUES.messageSummary, job, key)) report.sent += 1;
      }
    } catch (error) {
      if (error instanceof LoopWait || error instanceof LoopNotReady) continue;
      report.failed += 1;
      const name = error instanceof Error ? error.name : 'Error';
      log.error('Could not look after a message board', {
        workspaceId,
        name,
        code: pgErrorCode(error),
      });
    }
  }
  return report;
}

/**
 * Up to this many jobs due by time are picked from their own index; with more, the walk from the newest
 * message ends soon anyway.
 */
const TIMELY = 200;

/**
 * Jobs before talks, as a talk's sentence names its jobs by label. A job's status waits while a talk of it
 * that moved in the last 10 minutes gets its sentence, or it would tell the old state for half an hour. Not a
 * busy job, not a closed summary (hide_agent_names), and an everybody line not for a talk that is not: its
 * timing would tell of that one.
 *
 * The 100 due jobs with the newest message, found one of two ways, as walking all waiting jobs asked each of
 * them every minute. With at most `TIMELY` jobs due by time, a due job is one of those or one whose top
 * session ended in the last half hour (agent_jobs_timely), so only these are asked. With more, the walk. One
 * statement, in which only one way runs.
 */
export function dueJobs(): SQL {
  /** The due jobs among `where`, which names `j` and its top session `s`. */
  const due = (where: SQL) => sql`
    select j.id, j.last_at from agent_jobs j join agent_sessions s on s.id = j.id
     where ${where} and ${jobIsDue}
       and not (j.now_enc is not null and j.summarized_at > '2000-01-01' and j.unsummarized < 20 and exists (
         select 1 from agent_talk_jobs l join agent_talks k on k.id = l.talk_id
          where l.workspace_id = app_workspace_id() and l.job_id = j.id
            and (not l.shut or j.open_messages = 0)
            and k.unsummarized > 0 and k.tries = 0 and k.state_at > now() - interval '10 minutes'))`;
  return sql`
    with timely as materialized (
      select t.id from agent_jobs_timely(app_workspace_id(), ${sql.raw(String(TIMELY + 1))}) t (id)),
    found as materialized (
      select count(*) <= ${sql.raw(String(TIMELY))} as few, coalesce(array_agg(t.id), '{}') as ids from timely t)
    select d.id as "jobId" from (
      (${due(sql`(select few from found) and j.id = any (array(
          select unnest((select ids from found))
          union all select e.id from agent_jobs_ended(app_workspace_id()) e (id)))`)})
      union all
      (${due(sql`not (select few from found)`)} order by j.last_at desc limit 100)) d
     order by d.last_at desc limit 100`;
}

function dueSummaries(deps: WorkerDeps, workspaceId: string): Promise<MessageSummaryJob[]> {
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    const jobs = await tx.execute<{ jobId: string }>(dueJobs());
    const talks = await tx.execute<{ talkId: string }>(sql`
      select k.id as "talkId" from agent_talks k
       where ${talkIsDue} order by k.last_at desc limit 100`);
    return [...jobs, ...talks].map((due) => ({ workspaceId, ...due }));
  });
}

/** One summary: what it reads, what it asks, and what becomes of the answer. */
type Summary<Input extends { content: string }, Answer, Words> = {
  name: string;
  system: string;
  schema: z.ZodType<Answer>;
  /** null: nothing to do, or not now. */
  read: (tx: Tx) => Promise<Input | null>;
  /** null: an answer that cannot be used. */
  words: (input: Input, answer: Answer) => Words | null;
  write: (tx: Tx, input: Input, words: Words) => Promise<unknown>;
  /** After a bad answer. */
  bad: (tx: Tx, input: Input) => Promise<unknown>;
  /** When no call may go out now. Without it the row stays as it is, and the next minute asks. */
  wait?: (tx: Tx) => Promise<unknown>;
};

/** One model call: a talk's sentence, a job's summary, or the paragraph of one reader. */
export async function writeMessageSummary(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  job: MessageSummaryJob,
): Promise<void> {
  // The minute's job sends a row again while its call is still out.
  await onlyOnce(`message-summary ${messageSummaryKey(job)}`, async () => {
    if ('talkId' in job) await summarize(deps, loop, job.workspaceId, talkSummary(deps, job));
    else if ('jobId' in job) await summarize(deps, loop, job.workspaceId, jobSummary(deps, job));
    else await summarize(deps, loop, job.workspaceId, readerBrief(deps, job));
  });
}

async function summarize<Input extends { content: string }, Answer, Words>(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  workspaceId: string,
  summary: Summary<Input, Answer, Words>,
): Promise<void> {
  const inWorkspace = <T>(run: (tx: Tx) => Promise<T>) =>
    withWorkspaceWorker(deps.db, workspaceId, run);
  let input: Input | null = null;
  try {
    if (!loop) throw new LoopWait('no_endpoint');
    const checked = await assertCanCall(loop, workspaceId);
    const read = await inWorkspace(summary.read);
    if (!read) return;
    input = read;
    const answer = await callModel(loop, {
      workspaceId,
      jobKind: 'summarize',
      charsRead: read.content.length,
      request: requestOf(summary, read.content),
      schema: summary.schema,
      checked,
    });
    const words = summary.words(read, answer);
    if (words === null) throw new BadAnswer('wrong_shape');
    await inWorkspace(async (tx) => {
      // One that is being switched on is older than what was read beside it, and nobody sees it yet: with
      // its lock the write does, and leaves words that know nothing of it unsaid.
      await holdRules(tx, workspaceId);
      await summary.write(tx, read, words);
    });
  } catch (error) {
    // The cap, the loop off, the endpoint in trouble.
    if (error instanceof LoopWait || error instanceof LoopNotReady) {
      if (summary.wait) await inWorkspace(summary.wait);
      return;
    }
    if (!(error instanceof BadAnswer) || !input) throw error;
    const read = input;
    await inWorkspace((tx) => summary.bad(tx, read));
  }
}

const TASK = 'agent_sessions.task_enc';
const LABEL = 'agent_jobs.label_enc';
const JOB_TITLE = 'agent_jobs.title_enc';
const TITLE = 'agent_talks.title_enc';
const DETAIL = 'agent_talks.detail_enc';
type Decrypt = (column: string, rowId: string, bytes: Uint8Array) => string;
type Read = (column: string, rowId: string, bytes: Uint8Array | null) => string | null;
/** null also for a value that is damaged, which the decrypter logs: the board goes without that one. */
const readable =
  (decrypt: Decrypt): Read =>
  (column, rowId, bytes) => {
    try {
      return bytes && decrypt(column, rowId, bytes);
    } catch (error) {
      if (error instanceof IntegrityError) return null;
      throw error;
    }
  };

const sealed = async (
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  column: string,
  rowId: string,
  text: string,
): Promise<Buffer> => Buffer.from(await encryptField(tx, deps, workspaceId, column, rowId, text));

type NameRow = {
  id: string;
  person: string;
  task: Buffer | null;
  taskOpen: boolean;
  label: Buffer | null;
  labelOpen: boolean;
  /** Whether everybody may open it, as the policy of agent_jobs says. */
  open: boolean;
};
/**
 * What these jobs' names are made of. Nobody checks a task line against the access rules, so with one on its
 * words are its own person's alone, as in `find`. An everybody label counts once its job is judged since the
 * newest rule, never one not judged yet.
 */
const nameRows = async (tx: Tx, ids: string[]): Promise<NameRow[]> => [
  ...(await tx.execute<NameRow>(sql`
    select s.id, s.person_id as person, s.task_enc as task,
           not (s.private or s.limited) and rules.since is null as "taskOpen",
           j.label_enc as label,
           coalesce(j.summary_open and (rules.since is null or (j.access_checked_at >= rules.since
                      and coalesce(j.summarized_at >= rules.since, true))), false) as "labelOpen",
           coalesce(j.open_messages > 0 and coalesce(j.access_checked_at >= rules.since, rules.since is null),
                    false) as open
      from agent_sessions s left join agent_jobs j on j.id = s.id
           cross join (select agent_rules_since() as since) rules
     where s.workspace_id = app_workspace_id() and s.id = any(${uuids(ids)})`)),
];
/** `reader`: who alone reads it, null when others do: they learn no name that rests on what is hidden from them. */
const nameFrom = (row: NameRow, reader: string | null, read: Read): string => {
  const own = row.person === reader;
  return jobName(
    own || row.labelOpen ? read(LABEL, row.id, row.label) : null,
    own || row.taskOpen ? read(TASK, row.id, row.task) : null,
  );
};

/** What a summary is found by, under the id of its talk or job. `who` is that id, a time, and who may read it. */
const writeFound = (tx: Tx, finds: 'talk' | 'job', text: string, who: SQL) =>
  tx.execute(sql`
    insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                     access_keys, access_checked_at, stems)
    select r.id, app_workspace_id(), ${finds}, r.id, r.at, r.audience, r.people, r.keys, r.checked,
           agent_message_stems(${wordsOf(text)})
      from (${who}) r(id, at, audience, people, keys, checked)
    on conflict (id) do update
      set at = excluded.at, audience_id = excluded.audience_id, person_ids = excluded.person_ids,
          access_keys = excluded.access_keys, access_checked_at = excluded.access_checked_at,
          stems = excluded.stems`);

type TalkRow = {
  messages: number;
  state: TalkState;
  asked: boolean;
  /** How many questions in it wait for an answer and may call a person. */
  open: number;
  jobs: string[];
  /** Who alone reads it, null when more than one do. */
  reader: string | null;
  /** Up to when its questions call nobody: a person decided it (count_agent_message in 421), or they were answered. */
  decidedAt: string | null;
  /** Whose agent wrote its first message. */
  starter: string;
  /** What was written about it, where that may still go to its readers. */
  title: Buffer | null;
  detail: Buffer | null;
  unsummarized: number;
  askedAt: string | null;
  /** When its sentence was last written: what came since is new in it. */
  summarizedAt: string | null;
  readAt: string;
  rules: string | null;
};
type MessageRow = {
  id: string;
  kind: MessageKind;
  byPerson: boolean;
  fromId: string | null;
  fromJob: string;
  toId: string;
  toJob: string;
  toPersonId: string;
  enc: Buffer;
  open: boolean;
  seen: boolean;
  settled: boolean;
};

function talkSummary(
  deps: WorkerDeps,
  { workspaceId, talkId }: { workspaceId: string; talkId: string },
): Summary<
  { content: string; shown: Shown; talk: TalkRow },
  z.infer<typeof TalkAnswer>,
  NonNullable<ReturnType<typeof talkWords>> & { next: ReturnType<typeof stateOf> }
> {
  const ofTalk = sql`m.workspace_id = app_workspace_id() and m.talk_id = ${talkId}::uuid`;
  // What it was read as. Whatever changes it makes it due again by itself: a message, an answer in
  // another talk, a question whose text is gone, a name that was closed, somebody's Done.
  const asRead = ({ messages, unsummarized, askedAt }: TalkRow) => sql`
    k.workspace_id = app_workspace_id() and k.id = ${talkId} and k.messages = ${messages}
    and k.unsummarized = ${unsummarized} and k.asked_at is not distinct from ${askedAt}::timestamptz`;
  return {
    name: 'talk_summary',
    system: TALK_PROMPT,
    schema: TalkAnswer,
    async read(tx) {
      const [talk] = await tx.execute<TalkRow>(sql`
        select k.messages, k.state, k.asked_at is not null as asked, k.job_ids as jobs,
               (select count(*)::int from agent_messages m where ${ofTalk} and ${withText}
                   and m.kind = 'question' and m.answered_at is null
                   and m.created_at > coalesce(k.decided_at, '-infinity')) as open,
               who.reader, k.decided_at::text as "decidedAt", k.unsummarized, k.asked_at::text as "askedAt",
               k.summarized_at::text as "summarizedAt",
               now()::text as "readAt", agent_rules_since()::text as rules,
               coalesce((select m.from_person_id from agent_messages m where ${ofTalk} and m.kind <> 'notice'
                          order by m.created_at, m.id limit 1), k.person_ids[1]) as starter,
               case when told.told then k.title_enc end as title, case when told.told then k.detail_enc end as detail
          from agent_talks k
               cross join lateral (select case when k.audience_id <> k.workspace_id and cardinality(k.person_ids) = 1
                                               then k.person_ids[1] end as reader) who
               cross join lateral (select agent_talk_told(who.reader, k.person_ids, k.summarized_at) as told) told
         where k.id = ${talkId} and ${talkIsDue} and ${mayAsk}`);
      if (!talk) return null;
      // looks: how far each person has seen it. word: what any person said last.
      const rows = await tx.execute<MessageRow>(sql`
        with near as (
          (select m.id from agent_messages m where m.talk_id = ${talkId} and ${withText}
            order by m.created_at, m.id limit 1)
          union
          (select m.id from agent_messages m where m.talk_id = ${talkId} and ${withText}
            order by m.created_at desc, m.id desc limit 60)),
        looks as (
          select l.person, max(l.at) as at, max(l.at) filter (where l.said) as word from (
            select m.from_person_id as person, m.created_at as at, true as said
              from agent_messages m where ${ofTalk} and m.by_person
            union all
            select d.person_id, d.done_at, false from agent_talk_marks d
             where d.talk_id = ${talkId} and d.done_at is not null) l group by l.person)
        select m.id, m.kind, m.by_person as "byPerson", m.text_enc as enc, m.to_person_id as "toPersonId",
               m.from_id as "fromId", coalesce(f.job_id, f.root_id) as "fromJob",
               m.to_id as "toId", coalesce(t.job_id, t.root_id) as "toJob",
               m.kind = 'question' and m.answered_at is null
                 and m.created_at > coalesce(${talk.decidedAt}::timestamptz, '-infinity') as open,
               exists (select 1 from looks l where l.person = m.to_person_id and l.at >= m.created_at) as seen,
               exists (select 1 from looks l where l.word >= m.created_at
                          or (l.person = ${talk.starter}::uuid and l.at >= m.created_at)) as settled
          from near join agent_messages m on m.id = near.id and m.workspace_id = app_workspace_id()
               join agent_sessions t on t.id = m.to_id left join agent_sessions f on f.id = m.from_id
         order by m.created_at, m.id`);
      const names = rows.length > 0 ? await nameRows(tx, talk.jobs) : [];
      const input = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
        const words = readable(decrypt);
        const read = rows.flatMap(
          ({ id, enc, fromId, fromJob, toId, toJob, ...row }): TalkMessage[] => {
            const text = words(TEXT_COLUMN, id, enc);
            const from = fromId ? { id: fromId, job: fromJob } : null;
            return text === null ? [] : [{ ...row, id, from, to: { id: toId, job: toJob }, text }];
          },
        );
        if (read.length === 0) return null;
        const named = new Map(names.map((row) => [row.id, nameFrom(row, talk.reader, words)]));
        // In the order the jobs came into it, the one that started it first.
        const jobs = new Map(talk.jobs.map((id) => [id, named.get(id) ?? jobName(null, null)]));
        const before =
          [words(TITLE, talkId, talk.title), words(DETAIL, talkId, talk.detail)]
            .filter(Boolean)
            .join('. ') || null;
        return { ...talkContent({ jobs, messages: talk.messages, before }, read), talk };
      });
      // Nothing in it can be read any more: what was written about it stays, as an old sentence.
      if (!input) {
        await tx.execute(sql`
          update agent_talks k set unsummarized = 0, tries = 3 where ${asRead(talk)}`);
      }
      return input;
    },
    words({ talk, shown }, answer) {
      const words = talkWords(answer);
      return words && { ...words, next: stateOf(talk, answer, shown) };
    },
    async write(tx, { talk }, { title, detail, next }) {
      const seal = (column: string, text: string | null) =>
        text === null ? null : sealed(tx, deps, workspaceId, column, talkId, text);
      const { state, clash, claim } = next;
      const moved = state !== talk.state;
      // Answered without reply_to: from here on nothing is due for its questions.
      const answered = talk.asked && (state === 'settled' || state === 'waiting');
      const written = await tx.execute(sql`
        update agent_talks k
           set title_enc = ${await seal(TITLE, title)}, detail_enc = ${await seal(DETAIL, detail)},
               ${moved ? sql`state = ${state}, state_at = now(),` : sql``}
               needs_why = ${claim.length > 0 ? 'approval' : null},
               ${answered ? sql`asked_at = null, decided_at = k.last_at,` : sql``}
               unsummarized = 0, tries = 0, summarized_at = ${talk.readAt}::timestamptz
         where ${asRead(talk)} and k.state = ${talk.state}
           and agent_rules_since() is not distinct from ${talk.rules}::timestamptz
           and not exists (select 1 from agent_talk_marks d
                            where d.talk_id = k.id and d.done_at > ${talk.readAt}::timestamptz)
           and not ${erasing(sql`${talk.readAt}::timestamptz`)} returning k.id`);
      // It is due again by itself (asRead).
      if (written.length === 0) return;
      await tellClash(tx, deps, workspaceId, talkId, clash);
      await tellClaim(tx, deps, workspaceId, claim, talk.summarizedAt);
      const text = [title, detail].filter(Boolean).join('\n');
      await writeFound(
        tx,
        'talk',
        text,
        sql`select k.id, k.last_at, k.audience_id, k.person_ids, k.access_keys, k.access_checked_at
              from agent_talks k where k.workspace_id = app_workspace_id() and k.id = ${talkId}`,
      );
    },
    // The third in a row gives it up until the next message, and 3 stays: its sentence is an old one.
    bad: (tx, { talk }) =>
      tx.execute(sql`
        update agent_talks k
           set tries = tries % 3 + 1, unsummarized = case when tries % 3 < 2 then unsummarized else 0 end
         where ${asRead(talk)}`),
  };
}

type JobRow = {
  messages: number;
  openMessages: number;
  unsummarized: number;
  open: boolean;
  /** Whether its name may stay: it was written for the same readers, and under the same rules. */
  same: boolean;
  label: Buffer | null;
  title: Buffer | null;
  task: Buffer | null;
  hidden: boolean;
  person: string;
  /** A job of a team agent's own key: that agent reads its summary, and not all its person reads. */
  team: boolean;
  /** The key that started it, and whose access it reads with: its person, or a team agent itself. */
  key: string;
  reader: string;
  /** The time it is due by, as it was read: a write compares it. */
  was: string | null;
  readAt: string;
  rules: string | null;
};
type ToldRow = {
  id: string;
  state: TalkState;
  title: Buffer | null;
  detail: Buffer | null;
  firstId: string | null;
  first: Buffer | null;
};
/** A talk's sentence, or the text of its first message while it has none that may be told here. */
const toldBy = (read: Read, { id, state, title, detail, firstId, first }: ToldRow) => ({
  id,
  state,
  title: read(TITLE, id, title),
  detail: read(DETAIL, id, detail),
  first: firstId && read(TEXT_COLUMN, firstId, first),
});

/**
 * Whether a team agent reads ready or delivered message `m`: the policy agent_messages_app
 * (421-agent-talks.sql) as it gives a message to the agent's key, repeated for the worker, which reads
 * everything and writes the agent's summary from these alone. `person`: whom the agent works for. `key` and
 * `reader`: the agent as its job's session has it. `rules`: agent_rules_since().
 *
 * A change to that policy changes this in the same pull request: summaries-reads.test.ts takes both through
 * made-up worlds.
 */
export const teamReads = (
  m: SQL,
  job: { person: string; key: string; reader: string; rules: string | null },
): SQL => {
  const ofKey = (session: SQL) => sql`exists (
    select 1 from agent_sessions o where o.id = ${session} and o.principal_id = ${job.key}::uuid)`;
  const keys = sql`(select agent_person_keys(app_workspace_id(), ${job.reader}::uuid))`;
  return sql`(
    (${m}.from_person_id = ${job.person}::uuid and ${ofKey(sql`${m}.from_id`)})
    or ((${m}.access_keys is null or ${m}.access_keys <@ ${keys})
        and agent_may_read(${m}, ${job.person}::uuid, ${keys}, ${job.rules}::timestamptz)
        and (agent_team_reads(${m}.audience_id, ${m}.access_checked_at, ${job.person}::uuid, ${job.rules}::timestamptz)
             or ${ofKey(sql`${m}.to_id`)})))`;
};

function jobSummary(
  deps: WorkerDeps,
  { workspaceId, jobId }: { workspaceId: string; jobId: string },
): Summary<
  { content: string; job: JobRow; kept: Pick<JobWords, 'label' | 'title'> | null; talks: string[] },
  z.infer<typeof JobAnswer>,
  JobWords
> {
  // As it was read: a name that was closed since, or what everybody may read now, makes it due anew.
  const asRead = ({ was }: JobRow) => sql`
    j.workspace_id = app_workspace_id() and j.id = ${jobId}
    and j.summarized_at is not distinct from ${was}::timestamptz`;
  return {
    name: 'job_summary',
    system: JOB_PROMPT,
    schema: JobAnswer,
    async read(tx) {
      // open: written from what every member may read, for everybody. Else for its own person alone.
      const [job] = await tx.execute<JobRow>(sql`
        select j.messages, j.open_messages as "openMessages", j.unsummarized, o.open,
               j.summary_open = o.open
                 and case when o.open then coalesce(j.summarized_at >= rules.since, rules.since is null)
                          when who.team then agent_job_told(j, rules.since) else true end as same,
               j.label_enc as label, j.title_enc as title,
               s.task_enc as task, s.private or s.limited as hidden, j.person_id as person,
               who.team, s.principal_id as key, who.reader,
               j.summarized_at::text as was, now()::text as "readAt",
               rules.since::text as rules
          from agent_jobs j join agent_sessions s on s.id = j.id
               cross join (select agent_rules_since() as since) rules
               cross join lateral (select r.id as reader, r.id is distinct from j.person_id as team
                                     from (select agent_session_reader(j.id) as id) r) who
               cross join lateral (select j.open_messages > 0 and
                 coalesce(j.access_checked_at >= rules.since, rules.since is null) as open) o
         where j.id = ${jobId} and ${jobIsDue} and ${mayAsk}`);
      if (!job) return null;
      const named = Boolean(job.label && job.title && job.same);
      // A job's name stays unless its own rows change, so while it is written a talk with another job is told
      // by its first words. `same`: an everybody name is good from summarized_at, a team agent's from its
      // write time (agent_job_told), a person's own always. With no rule on a team agent's is good too.
      //
      // A team agent's summary for a job of its own key is written from what the agent may read, not its
      // person: another key's session, in a private folder or under a rule, can be in the job. `reads`:
      // message `m` as the policy hands it to the agent's key (teamReads). A talk's sentence is told only
      // when the agent reads all of it, never for one somebody keeps to their own agents (it names their
      // private jobs); else the first words the agent reads.
      const kept = (row: SQL) =>
        sql`not agent_team_reads(${row}.audience_id, null, ${job.person}::uuid, null)`;
      const reads = (m: SQL) => teamReads(m, job);
      const forTeam = job.team ? sql`and ${reads(sql`m`)}` : sql``;
      const whole = job.team
        ? sql`and not ${kept(sql`k`)} and agent_talk_told(null, k.person_ids, k.summarized_at)
              and not exists (select 1 from agent_messages w
                               where w.talk_id = k.id and w.state in ('ready', 'delivered') and not ${reads(sql`w`)})`
        : sql``;
      const talks = await tx.execute<ToldRow>(sql`
        select k.id, k.state, case when own.told then k.title_enc end as title,
               case when own.told then k.detail_enc end as detail, f.id as "firstId", f.text_enc as first
          from agent_talks k cross join lateral (
            select k.title_enc is not null and (${named} or cardinality(k.job_ids) = 1)
                   ${whole}
                   and ${isTold(job.open ? null : job.person)} as told) own
               left join lateral (
            select m.id, m.text_enc from agent_messages m
             where not own.told and m.talk_id = k.id and ${withText}
               and (${job.open} or agent_may_read(m, ${job.person}::uuid, agent_person_keys(app_workspace_id(), ${job.person}::uuid), agent_rules_since()))
               ${forTeam}
             order by m.created_at, m.id limit 1) f on true
         where k.workspace_id = app_workspace_id()
           and k.id = any(array(select agent_talks_in(${jobId}, ${job.open})))
         order by k.last_at desc, k.id desc`);
      const notes = await tx.execute<{ id: string; enc: Buffer; from: string }>(sql`
        select m.id, m.text_enc as enc,
               case when m.by_person then 'a person' when m.kind = 'notice' then 'One Brain'
                    when m.from_id = ${jobId} then 'the lead' else 'a helper' end as "from"
          from agent_messages m
         where m.job_id = ${jobId} and m.talk_id is null and ${withText}
           and (not ${job.open} or (m.audience_id = m.workspace_id and m.access_keys is null
                and coalesce(m.access_checked_at >= ${job.rules}::timestamptz, ${job.rules}::timestamptz is null)))
           ${forTeam}
         order by m.created_at desc, m.id desc limit 200`);
      const input = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
        const read = readable(decrypt);
        const told = talks.map((row) => toldBy(read, row)).filter((row) => row.title || row.first);
        const said = notes.flatMap(({ id, enc, from }) => {
          const text = read(TEXT_COLUMN, id, enc);
          return text === null ? [] : [{ from, text }];
        });
        if (told.length + said.length === 0) return null;
        const task = job.open && (job.hidden || job.rules) ? null : read(TASK, jobId, job.task);
        const label = named && read(LABEL, jobId, job.label);
        const title = named && read(JOB_TITLE, jobId, job.title);
        return {
          ...jobContent(task, told.reverse(), said.reverse()),
          job,
          kept: label && title ? { label, title } : null,
        };
      });
      if (!input) {
        await tx.execute(sql`
          update agent_jobs j set unsummarized = greatest(j.unsummarized - ${job.unsummarized}, 0), tries = 0
           where ${asRead(job)}`);
      }
      return input;
    },
    words: ({ content, kept, talks }, answer) => jobWords(answer, kept, talks, content),
    // Not over an erasure, nor once a new rule holds, which judges first. The one place that sets written_at:
    // when the words were read, and not before the rule they were read under, so a write that knew the newest
    // rule counts as after it.
    async write(tx, { job }, { label, title, now, summary }) {
      const seal = (column: string, text: string) =>
        sealed(tx, deps, workspaceId, column, jobId, text);
      const written = await tx.execute(sql`
        update agent_jobs j
           set label_enc = ${await seal(LABEL, label)}, title_enc = ${await seal(JOB_TITLE, title)},
               now_enc = ${await seal('agent_jobs.now_enc', now)},
               summary_enc = ${await seal('agent_jobs.summary_enc', JSON.stringify(summary))},
               summary_messages = ${job.open ? job.openMessages : job.messages}, summary_open = ${job.open},
               unsummarized = greatest(j.unsummarized - ${job.unsummarized}, 0), tries = 0,
               summarized_at = ${job.readAt}::timestamptz,
               written_at = greatest(${job.readAt}::timestamptz, ${job.rules}::timestamptz)
         where ${asRead(job)}
           and not ${erasing(sql`${job.readAt}::timestamptz`)}
           and agent_rules_since() is not distinct from ${job.rules}::timestamptz returning j.id`);
      if (written.length === 0) return;
      const text = [label, title, now, summary.map((part) => part.text).join('')].join('\n');
      await writeFound(
        tx,
        'job',
        text,
        job.open
          ? sql`select j.id, coalesce(j.open_last_at, j.last_at), j.workspace_id, array[j.person_id], null::uuid[],
                       ${job.readAt}::timestamptz from agent_jobs j where j.workspace_id = app_workspace_id() and j.id = ${jobId}`
          : sql`select j.id, j.last_at, j.person_id, array[j.person_id], null::uuid[], null::timestamptz
                  from agent_jobs j where j.workspace_id = app_workspace_id() and j.id = ${jobId}`,
      );
    },
    // Waits half an hour, and after three bad answers in a row until the job's next message. A summary older
    // than a new rule stops counting as everybody's. written_at stays, since a team agent's view of its
    // own-key job rests on it. Older rows without it take agent_job_words_at.
    bad: (tx, { job }) =>
      tx.execute(sql`
        update agent_jobs j
           set tries = (tries + 1) % 3, summarized_at = ${job.readAt}::timestamptz,
               written_at = agent_job_words_at(j),
               summary_open = summary_open and ${job.same},
               unsummarized = case when tries < 2 then unsummarized else greatest(unsummarized - ${job.unsummarized}, 0) end
         where ${asRead(job)}`),
  };
}

/** The paragraph on top, for one reader and the end of their last visit (getBrief, summarize.ts). */
function readerBrief(
  deps: WorkerDeps,
  { workspaceId, personId, since, talkIds }: Extract<MessageSummaryJob, { personId: string }>,
): Summary<
  {
    content: string;
    /** Its talks by their number. */
    talks: string[];
    /** The sentences it rests on (SealedBrief). */
    rests: string[];
    /** null: one the reader may not open. */
    jobs: (string | null)[];
    messages: number;
    askedAt: string;
    readAt: string;
    rules: string | null;
  },
  z.infer<typeof BriefAnswer>,
  BoardPart[]
> {
  // Still asked for: no other visit since, and no other job wrote it or gave up.
  const isAsked = sql`v.workspace_id = app_workspace_id() and v.person_id = ${personId}
    and v.brief_since = ${since}::timestamptz and v.brief_messages is null`;
  const none = (tx: Tx) =>
    tx.execute(sql`
      update agent_board_visits v set brief_messages = 0, brief_at = now() where ${isAsked}`);
  return {
    name: 'board_brief',
    system: BRIEF_PROMPT,
    schema: BriefAnswer,
    async read(tx) {
      const [visit] = await tx.execute<{
        askedAt: string;
        readAt: string;
        rules: string | null;
      }>(sql`
        select v.brief_at::text as "askedAt", now()::text as "readAt", agent_rules_since()::text as rules
          from agent_board_visits v where ${isAsked} and ${mayAsk}`);
      if (!visit) return null;
      // The same condition as when it was asked for: a talk may have gone on since, or need the reader now.
      const talks = await tx.execute<
        Omit<ToldRow, 'firstId' | 'first'> & { sentence: string; jobs: string[]; messages: number }
      >(sql`
        select k.id, ${sentenceOf} as sentence, k.state, k.title_enc as title, k.detail_enc as detail,
               k.job_ids as jobs, k.messages
          from unnest(${uuids(talkIds)}) with ordinality asked(id, place) join agent_talks k on k.id = asked.id
         where k.workspace_id = app_workspace_id() and ${isNews(personId, visit.rules)}
         order by asked.place`);
      if (talks.length === 0) {
        // Nothing to tell just now, and nothing went wrong: the reader's next look finds what there is.
        await tx.execute(sql`
          update agent_board_visits v set brief_since = null, brief_at = null where ${isAsked}`);
        return null;
      }
      const jobs = await nameRows(tx, [...new Set(talks.flatMap((talk) => talk.jobs))]);
      const input = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
        const read = readable(decrypt);
        const rows = talks
          .map((row) => ({ ...row, ...toldBy(read, { ...row, firstId: null, first: null }) }))
          .filter(({ title }) => title);
        if (rows.length === 0) return null;
        const names = new Map(jobs.map((row) => [row.id, nameFrom(row, personId, read)]));
        const told = briefContent(rows, names);
        const opens = new Set(
          jobs.filter(({ person, open }) => open || person === personId).map(({ id }) => id),
        );
        return {
          ...told,
          rests: talks.map(({ sentence }) => sentence),
          jobs: told.jobs.map((id) => (opens.has(id) ? id : null)),
          ...visit,
        };
      });
      if (!input) await none(tx);
      return input;
    },
    words: ({ content, talks, jobs }, answer) => briefWords(answer, talks, jobs, content),
    // As a job's summary: not over an erasure, and not once a new rule holds. Nor when it was asked for
    // again since: a name in it was closed.
    async write(tx, { rests, messages, askedAt, readAt, rules }, text) {
      const brief: SealedBrief = { text, talks: rests };
      const enc = await sealed(
        tx,
        deps,
        workspaceId,
        BRIEF_COLUMN,
        personId,
        JSON.stringify(brief),
      );
      await tx.execute(sql`
        update agent_board_visits v set brief_enc = ${enc}, brief_messages = ${messages}, brief_at = now()
         where ${isAsked} and v.brief_at = ${askedAt}::timestamptz and not ${erasing(sql`${readAt}::timestamptz`)}
           and agent_rules_since() is not distinct from ${rules}::timestamptz`);
    },
    bad: none,
    wait: none,
  };
}

/**
 * A team agent's own job words from before the newest rule are no longer shown to it (agent_job_told). Each
 * such job is due once per rule, however old, and gets its name back from what the agent reads now: one model
 * call each, 100 jobs a minute, newest first.
 *
 * The job ids are read once and taken 500 at a time, each page rechecking them with rows locked, so two runs
 * take none twice. With no rule or no team job it costs one statement.
 */
export async function renewJobWords(deps: WorkerDeps, workspaceId: string): Promise<number> {
  const inWorkspace = <T>(run: (tx: Tx) => Promise<T>) =>
    withWorkspaceWorker(deps.db, workspaceId, run);
  const old = await inWorkspace((tx) =>
    tx.execute<{ id: string }>(
      sql`select t.id from agent_jobs_to_renew((select agent_rules_since())) t (id) order by t.id`,
    ),
  );
  let all = 0;
  for (let from = 0; from < old.length; from += 500) {
    const ids = uuids(old.slice(from, from + 500).map(({ id }) => id));
    const [row] = await inWorkspace((tx) =>
      tx.execute<{ due: number }>(
        sql`select renew_agent_job_words((select agent_rules_since()), ${ids}) as due`,
      ),
    );
    all += row?.due ?? 0;
  }
  return all;
}

/**
 * Words about talks and jobs from before a new rule may name what the rule hides, so only their own person
 * reads them until this runs: after the old messages are judged, and again while something waits. What names
 * nothing hidden is shown again and the rest rewritten. Nothing to do costs two statements. A session turning
 * private needs no call (hide_agent_names).
 */
export async function settleBoardNames(
  deps: WorkerDeps,
  workspaceId: string,
): Promise<{ closed: number; opened: number; waiting: number }> {
  const inWorkspace = <T>(run: (tx: Tx) => Promise<T>) =>
    withWorkspaceWorker(deps.db, workspaceId, run);
  // Not only after a new rule: words that an older worker wrote without their time get it here too.
  await renewJobWords(deps, workspaceId);
  const jobs = await inWorkspace((tx) =>
    tx.execute<{ id: string; waits: boolean; hides: boolean; since: string }>(sql`
      select u.id, u.waits, u.hides, agent_rules_since()::text as since from agent_jobs_unsettled() u`),
  );
  const [first] = jobs;
  if (!first) return { closed: 0, opened: 0, waiting: 0 };
  const waiting = jobs.filter(({ waits }) => waits).map(({ id }) => id);
  const judged = jobs.filter(({ waits }) => !waits);
  // The hidden names go first. A talk is told again only when all of its jobs are settled.
  const hidden = judged.filter(({ hides }) => hides);
  for (const { id } of hidden) {
    await inWorkspace((tx) => tx.execute(sql`select close_agent_names(${id})`));
  }
  // A few at a time: it holds up the sends of this workspace.
  for (let i = 0; i < judged.length; i += 20) {
    const ids = uuids(judged.slice(i, i + 20).map(({ id }) => id));
    await inWorkspace((tx) =>
      tx.execute(
        sql`select open_agent_jobs(${first.since}::timestamptz, ${ids}, ${uuids(waiting)})`,
      ),
    );
  }
  for (let told = 500; told === 500; ) {
    const [row] = await inWorkspace((tx) =>
      tx.execute<{ told: number }>(
        sql`select tell_agent_talks(${first.since}::timestamptz, 500) as told`,
      ),
    );
    told = row?.told ?? 0;
  }
  return { closed: hidden.length, opened: judged.length - hidden.length, waiting: waiting.length };
}
