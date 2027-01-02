import { type Caller, literal, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { heldFieldDecrypter } from '../crypto/fields.ts';
import { IntegrityError } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';
import type {
  BoardAgent,
  BoardJob,
  BoardMessage,
  BoardNames,
  BoardPart,
  BoardPerson,
  BoardTalk,
} from './board-types.ts';
import { TEXT_COLUMN } from './send.ts';
import { looksEnded } from './sessions.ts';

// Every board answer gets its rows here, so a talk looks the same in a list and a search. Who may read what
// is the tables' policies (421-agent-talks.sql). Each statement names the workspace, or Postgres reads a
// whole index. Jobs, agents and people come by id: found order changes with writes the reader may not know
// of.
//
// With an access rule on, a participant may not read every message of a talk. Then its numbers and jobs are
// those of the messages they read, and its time and state are what agent_talk_jobs says (isWhole, seenAt),
// here and in board.ts. Non-participants and workspace agents read all of a talk or nothing.

export type Wanted = {
  talks?: string[];
  jobs?: string[];
  messages?: string[];
  agents?: string[];
  /** Also the jobs that the summaries of `jobs` link to. */
  links?: boolean;
};
export type Shown = {
  talks: Map<string, BoardTalk>;
  jobs: Map<string, BoardJob>;
  messages: Map<string, BoardMessage>;
  agents: Map<string, BoardAgent>;
  people: Map<string, BoardPerson>;
  /** For the jobs in `wanted.jobs` alone. */
  summaries: Map<string, { parts: BoardPart[]; messages: number | null }>;
  /** For the jobs in `wanted.jobs` alone: the plain columns for the job's own person, the `open_` ones for everybody else. */
  counts: Map<string, { messages: number; notes: number; lastNoteAt: string | null }>;
};

type Time = string | Date;
type Sealed = Buffer | null;
type TalkRow = Pick<
  BoardTalk,
  'id' | 'state' | 'jobs' | 'messages' | 'starred' | 'unread' | 'done'
> & {
  stateAt: Time;
  firstAt: Time;
  lastAt: Time;
  titleEnc: Sealed;
  detailEnc: Sealed;
};
type MessageRow = Pick<BoardMessage, 'id' | 'kind' | 'from' | 'person'> & {
  to: string;
  at: Time;
  textEnc: Sealed;
};
/** The first message of a talk that the reader may read, which gives it its title. */
type FirstRow = { talk: string; id: string; textEnc: Sealed };
type AgentRow = Omit<BoardAgent, 'name' | 'lead' | 'ended'> & { ended: boolean; taskEnc: Sealed };
type JobRow = Pick<BoardJob, 'id' | 'person' | 'helpers'> & {
  /** The reader may read the job itself. Else a talk or an agent they may read names it. */
  open: boolean;
  /** A rule is on, and it is somebody else's: the words of its task stay hidden. */
  ruled: boolean;
  /** null when the reader may not read the job. */
  lastAt: Time | null;
  labelEnc: Sealed;
  titleEnc: Sealed;
  nowEnc: Sealed;
  summaryEnc: Sealed;
  summaryMessages: number | null;
  messages: number;
  notes: number;
  lastNoteAt: Time | null;
  done: boolean;
  // Of its top session: null when the reader may not see that one.
  address: string | null;
  startedAt: Time | null;
  endedAt: Time | null;
  taskEnc: Sealed;
};
/** The text of a sealed value, null for none. */
type Open = (column: string, rowId: string, bytes: Sealed) => string | null;

/** Everything one answer shows. Inside the caller's transaction (withPrincipal). */
export async function showBoard(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  wanted: Wanted,
  seen: Seen = ASKED,
): Promise<Shown> {
  // What needs nothing of each other goes out together: to wait for an answer costs more than most answers.
  const [talks, messages] = await Promise.all([
    talkRows(tx, seen, lower(wanted.talks)),
    messageRows(tx, lower(wanted.messages)),
  ]);
  const untitled = talks.filter((talk) => !talk.titleEnc).map((talk) => talk.id);
  const [firsts, agents] = await Promise.all([
    firstRows(tx, untitled),
    agentRows(tx, seen, [
      ...lower(wanted.agents),
      ...messages.flatMap(({ from, to }) => (from ? [from, to] : [to])),
    ]),
  ]);
  const own = lower(wanted.jobs);
  const inTalks = talks.map((talk) => talk.id);
  const named = [...talks.flatMap((talk) => talk.jobs), ...agents.map((agent) => agent.job)];
  const jobs = await jobRows(tx, seen, own, named, inTalks);
  const sealed = [...talks, ...messages, ...firsts, ...agents, ...jobs].some((row) =>
    Object.values(row).some((value) => value instanceof Uint8Array),
  );
  const key = sealed ? await heldFieldDecrypter(tx, ctx, caller.workspaceId) : null;
  try {
    // One broken value is no reason to show nothing at all: it reads as none, and the log has its ids.
    const open: Open = (column, rowId, bytes) => {
      try {
        return bytes && key ? key.decrypt(column, rowId, bytes) : null;
      } catch (error) {
        if (error instanceof IntegrityError) return null;
        throw error;
      }
    };
    const asked = jobs.filter((job) => job.open && own.includes(job.id));
    const parts = new Map(
      asked.map((job) => [
        job.id,
        boardParts.open(open('agent_jobs.summary_enc', job.id, job.summaryEnc) ?? ''),
      ]),
    );
    if (wanted.links) {
      const linked = [...parts.values()].flat().flatMap(({ job }) => job ?? []);
      const more = linked.filter((id) => jobs.every((job) => job.id !== id));
      if (more.length > 0) jobs.push(...(await jobRows(tx, seen, more, [], [])));
    }
    const people = await peopleRows(
      tx,
      seen,
      [...jobs.map((job) => job.person), ...messages.map((message) => message.person)].filter(
        (id) => id !== null,
      ),
    );

    const nameOf = byId(people);
    const lines = new Map(
      firsts.map((m) => [m.talk, firstLine(open(TEXT_COLUMN, m.id, m.textEnc) ?? '')]),
    );
    const shownTalks = talks.map((row) => talkOf(row, open, lines.get(row.id) ?? null));
    const shownJobs = byId(
      jobs
        .map((row) => jobOf(row, open, nameOf.get(row.person)?.name, shownTalks))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    // A link leads to a job the reader may read, or is plain text.
    const linkOf = ({ job, ...part }: BoardPart): BoardPart =>
      job && (!wanted.links || shownJobs.has(job)) ? { ...part, job } : part;
    return {
      talks: byId(shownTalks),
      jobs: shownJobs,
      messages: byId(messages.map((row) => messageOf(row, open))),
      agents: byId(agents.map((row) => agentOf(row, open, shownJobs.get(row.job)?.label))),
      people: nameOf,
      summaries: new Map(
        asked.map(({ id, summaryMessages }) => [
          id,
          { parts: (parts.get(id) ?? []).map(linkOf), messages: summaryMessages },
        ]),
      ),
      counts: new Map(
        asked.map(({ id, messages, notes, lastNoteAt }) => [
          id,
          { messages, notes, lastNoteAt: lastNoteAt && iso(lastNoteAt) },
        ]),
      ),
    };
  } finally {
    key?.end();
  }
}

/** The jobs and people of an answer, by their ids. */
export function names(shown: Shown): BoardNames {
  return { people: [...shown.people.values()], jobs: [...shown.jobs.values()] };
}

const PARTS = z.array(
  z.object({ text: z.string(), talk: z.string().optional(), job: z.string().optional() }),
);
/** A sealed JSON value, `none` when it is not what it should be: a model wrote it. */
function opened<T>(text: string, schema: z.ZodType<T>, none: T): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return none;
  }
}
/** BoardPart[] as it is sealed in agent_jobs.summary_enc: JSON. The paragraph on top (agent_board_visits.brief_enc) has a form of its own. */
export const boardParts = {
  seal: (parts: BoardPart[]): string => JSON.stringify(parts),
  open: (text: string): BoardPart[] => opened(text, PARTS, []) as BoardPart[],
};

const iso = (time: Time): string => new Date(time).toISOString();
const lower = (ids: string[] = []): string[] => ids.map((id) => id.toLowerCase());
const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));
const uuids = (ids: string[]): SQL => sql`${literal(`{${[...new Set(ids)].join(',')}}`)}::uuid[]`;
/**
 * Who reads and since when the newest rule holds (null without one), as values. `newest`: without a rule,
 * when they may read the newest message of every talk they are in.
 */
export type Seen = { me: SQL; rules: SQL; newest: boolean };
/** For a caller that does not know them: asked once for a statement, not once for a row. */
export const ASKED: Seen = {
  me: sql`(select message_person())`,
  rules: sql`(select agent_rules_since())`,
  newest: false,
};
/** Whether everybody who holds the keys of talk `t` may read all of it now, as its policy says. */
export const isOpen = ({ rules }: Seen): SQL => sql`(
  t.audience_id = t.workspace_id
  and (t.access_keys is null or t.access_keys <@ (select readable_access_keys()))
  and (${rules} is null or coalesce(t.access_checked_at >= ${rules}, false)))`;
/**
 * Whether the caller is the person they count as or one of that person's own agents (agent_own, as
 * message_own() there). A workspace agent is not and reads with its own keys.
 */
const isThem = ({ me }: Seen): SQL => sql`agent_own(${me}, (select app_acts_as()))`;
/** Whether the reader may read every message of talk `t`. An agent of the workspace gets no other talk (agent_talks_app). */
const isWhole = (seen: Seen): SQL => sql`(${isOpen(seen)}
  or t.person_ids = array[${seen.me}] or not (${isThem(seen)}))`;
/** What session `s` works on. Nobody checks that line against the access rules: with one on it is as in `find` (find.ts). */
const taskOf = (seen: Seen): SQL => sql`case when ${seen.rules} is null
  or (s.person_id = ${seen.me} and (${isThem(seen)} or s.principal_id = app_principal_id())) then s.task_enc end`;
/** Whether the reader holds the keys of the message that row `l` in agent_talk_jobs rests on. */
export const holdsKeys = sql`(l.seen_keys is null or l.seen_keys <@ (select readable_access_keys()))`;
/**
 * When talk `t` was last written in as far as the reader may know: for one they do not read whole, the newest
 * they may read (agent_talk_jobs), or null.
 */
export const seenAt = (seen: Seen): SQL =>
  seen.newest
    ? sql`t.last_at`
    : sql`case when ${isWhole(seen)} then t.last_at else coalesce((
        select case when ${holdsKeys} then l.seen_at end
          from agent_talk_jobs l where l.talk_id = t.id and l.person_id = ${seen.me} limit 1), agent_talk_seen_at(t.id)) end`;

/**
 * Message `m` is there. The policy also shows a person what they sent that waits for or failed its rule
 * check: it is in no talk, and the board shows it to nobody.
 */
export const isSent = sql`m.state in ('ready', 'delivered')`;

/**
 * The reader may know the job of row `l` is in its talk: in a talk not for everybody it can be there for a
 * message they may not read, unless the job is their own (`mine`).
 */
export const tellsJob = (
  { me, rules }: Seen,
  job = sql`l.job_id`,
  mine = sql`l.person_id = ${me}`,
): SQL =>
  sql`((${rules} is null and not l.shut) or ${mine} or agent_talk_has_job(l.talk_id, ${job}))`;

/** What somebody is called who is no member any more. */
export const WHO_LEFT = 'Someone who left';

/** The first words of a text, '' when it has none. */
const words = (text: string | null, many: number): string =>
  (text ?? '').trim().split(/\s+/).slice(0, many).join(' ');

const TITLE_MAX = 120;
/** The first line with words in it, cut at a space. null when there is none. */
function firstLine(text: string): string | null {
  const line = text.match(/\S.*/)?.[0].trimEnd() ?? null;
  if (line === null || line.length <= TITLE_MAX) return line;
  const room = TITLE_MAX - '...'.length;
  const space = line.lastIndexOf(' ', room);
  // Without a space it is cut anywhere, but not inside of a character of two units.
  const cut =
    space > 0 ? line.slice(0, space) : line.slice(0, room).replace(/[\ud800-\udbff]$/, '');
  return `${cut.trimEnd()}...`;
}

async function talkRows(tx: Tx, seen: Seen, ids: string[]): Promise<TalkRow[]> {
  if (ids.length === 0) return [];
  // For a talk not read whole, the state is the one the reader knows (agent_talk_jobs): what it waits for may
  // be in a message they may not read. Titles, details and questions name jobs, which a rule or private
  // folder may hide later, and rest on every message there was. A reader alone in a talk reads their own
  // jobs' names; their workspace agent does not, and gets nothing written for its person alone
  // (agent_team_told). `who.them` is asked once.
  const alone = sql`case when who.them then ${seen.me} end`;
  return tx.execute<TalkRow>(sql`
    with talk as materialized (
      select t.id, t.job_ids, t.title_enc, t.detail_enc, w.told,
             p.last_at, p.part,
             case when p.part then r.messages else t.messages end as messages,
             case when p.part then r.first_at else t.first_at end as first_at,
             case when not p.part then t.state else coalesce(l.seen_state, 'open') end as state,
             case when not p.part then t.state_at else coalesce(l.seen_state_at, p.last_at) end as state_at
        from agent_talks t
        left join lateral (
          select count(*)::int as messages, min(m.created_at) as first_at from agent_messages m
           where m.workspace_id = app_workspace_id() and m.talk_id = t.id and ${isSent} having not ${isWhole(seen)}) r on true
        cross join lateral (
          select coalesce(r.messages < t.messages, false) as part, ${seenAt(seen)} as last_at offset 0) p
        cross join lateral (select ${isThem(seen)} as them offset 0) who
        cross join lateral (
          select agent_talk_told(${alone}, t.person_ids, t.summarized_at, ${seen.rules})
                 and (who.them or agent_team_told(t.audience_id, t.person_ids, ${seen.me}))
                 and (not p.part or t.summarized_at is null or agent_talk_was_open(t.id, t.summarized_at, ${seen.me}, (select readable_access_keys()))) as told offset 0) w
        left join lateral (
          select l.seen_state, l.seen_state_at from agent_talk_jobs l where p.part and l.talk_id = t.id and l.person_id = ${seen.me} limit 1) l on true
       where t.workspace_id = app_workspace_id() and t.id = any(${uuids(ids)}) and p.last_at is not null and coalesce(r.messages > 0, true))
    select t.id, t.state, t.state_at as "stateAt",
           case when t.part then agent_talk_known_jobs(t.id) else t.job_ids end as jobs,
           t.messages, t.first_at as "firstAt", t.last_at as "lastAt",
           case when t.told then t.title_enc end as "titleEnc", case when t.told then t.detail_enc end as "detailEnc",
           k.starred_at is not null as starred, coalesce(k.read_at < t.last_at, true) as unread,
           coalesce(k.done_at >= t.last_at, false) as done
      from talk t
      left join lateral (
        select k.starred_at, k.read_at, k.done_at from agent_talk_marks k
         where k.workspace_id = app_workspace_id() and k.person_id = ${seen.me} and k.talk_id = t.id offset 0) k on true`);
}

async function messageRows(tx: Tx, ids: string[]): Promise<MessageRow[]> {
  if (ids.length === 0) return [];
  return tx.execute<MessageRow>(sql`
    select m.id, m.kind, m.from_id as "from", m.to_id as "to", m.created_at as at,
           case when m.by_person then m.from_person_id end as person, m.text_enc as "textEnc"
      from agent_messages m
     where m.workspace_id = app_workspace_id() and m.id = any(${uuids(ids)})`);
}

async function firstRows(tx: Tx, talks: string[]): Promise<FirstRow[]> {
  if (talks.length === 0) return [];
  return tx.execute<FirstRow>(sql`
    select t.id as talk, f.id, f.text_enc as "textEnc"
      from unnest(${uuids(talks)}) t (id) cross join lateral (
        select m.id, m.text_enc from agent_messages m
         where m.workspace_id = app_workspace_id() and m.talk_id = t.id and ${isSent}
         order by m.created_at, m.id limit 1) f`);
}

async function agentRows(tx: Tx, seen: Seen, ids: string[]): Promise<AgentRow[]> {
  if (ids.length === 0) return [];
  return tx.execute<AgentRow>(sql`
    select s.id, s.address, coalesce(s.job_id, s.root_id) as job, ${taskOf(seen)} as "taskEnc",
           coalesce(${looksEnded(sql`s`, sql`r`)}, false) as ended
      from agent_sessions s left join agent_sessions r on r.workspace_id = app_workspace_id() and r.id = s.root_id
     where s.workspace_id = app_workspace_id() and s.id = any(${uuids(ids)}) order by s.id`);
}

/**
 * The jobs in `asked` the reader may read, and every one in `named`: they are in `talks` or belong to agents
 * the reader may read, so whose they are is known. For somebody else's job they get what every member may
 * read. Summaries only for `asked`.
 */
async function jobRows(
  tx: Tx,
  seen: Seen,
  asked: string[],
  named: string[],
  talks: string[],
): Promise<JobRow[]> {
  if (asked.length + named.length === 0) return [];
  const { me, rules } = seen;
  // A job of the reader's person. For a workspace agent its policy decides (agent_jobs_app); the person's own
  // agents have every job of the person, asked without reading who they are again.
  const mine = sql`(o.person = ${me} and (s.id is not null or agent_own(o.person, (select app_acts_as()))))`;
  const isAsked = sql`n.id = any(${uuids(asked)})`;
  // An agent of the workspace gets the numbers of its person's job that everybody gets.
  const part = (all: SQL, open: SQL) =>
    sql`case when ${mine} and ${isThem(seen)} then ${all} else ${open} end`;
  // What a model wrote about a job. A workspace agent reads that of a job of its own key, which rests on what
  // the key may read under the rules then (jobSummary): while a rule is on, one older than the newest rule
  // shows again once rewritten, and a closed one never. The write time says so (agent_job_told), not the time
  // the job is due. `w.since` is read once. One for everybody shows once its job is judged since the newest
  // rule. A job nobody judged has no such time and is not shown: `least` would skip the null and go by the
  // due time.
  const told = (
    column: SQL,
  ) => sql`case when (${mine} and (agent_own(o.person, (select app_acts_as()))
      or agent_job_told(j, w.since)))
    or (j.summary_open and (w.since is null
      or (j.access_checked_at >= w.since and coalesce(j.summarized_at >= w.since, true))))
    then ${column} end`;
  // How many messages a summary was made from. A summary not for everybody stores all of its job's, its
  // person's count. A workspace agent's own-key summary is written from what that key sent or got, while
  // another key of the person can be in the job, so it gets the count of an everybody summary alone, as for
  // the job's other numbers.
  const toldOf = sql`case when j.summary_open or (${mine} and ${isThem(seen)}) then ${told(sql`j.summary_messages`)} end`;
  const lastAt = part(sql`coalesce(r.last_at, j.last_at)`, sql`j.open_last_at`);
  // Of a job that is only named its time alone is shown: a hidden message changes it as the last one of its newest talk.
  const endsHidden = sql`not coalesce((
    select l.seen_at = l.last_at and ${holdsKeys} from agent_talk_jobs l
     where l.workspace_id = app_workspace_id() and l.job_id = j.id
     order by l.last_at desc, l.talk_id desc limit 1), true)`;
  // Without the top session's row the last message has to say it.
  const done = sql`coalesce(${looksEnded(sql`s`, sql`s`)}, ${lastAt} < now() - interval '11 minutes', true)`;
  return tx.execute<JobRow>(sql`
    select n.id, o.person, j.id is not null as open, w.since is not null and not ${mine} as ruled,
           ${lastAt} as "lastAt", ${told(sql`j.label_enc`)} as "labelEnc",
           ${told(sql`j.title_enc`)} as "titleEnc", ${told(sql`j.now_enc`)} as "nowEnc",
           case when ${isAsked} then ${told(sql`j.summary_enc`)} end as "summaryEnc",
           ${toldOf} as "summaryMessages",
           ${part(sql`coalesce(r.messages, j.messages)`, sql`j.open_messages`)} as messages,
           ${part(sql`coalesce(r.notes, j.notes)`, sql`j.open_notes`)} as notes,
           ${part(sql`case when r.messages is null then j.last_note_at else r.last_note_at end`, sql`j.open_last_note_at`)} as "lastNoteAt",
           ${done} as done,
           s.address, s.started_at as "startedAt",
           ${taskOf(seen)} as "taskEnc",
           coalesce(s.ended_at, case when ${done} then s.seen_at end) as "endedAt",
           (select count(*)::int from agent_sessions h
             where h.workspace_id = app_workspace_id() and h.job_id = n.id and h.id <> n.id) as helpers
      from unnest(${uuids([...asked, ...named])}) n (id)
      left join agent_jobs j on j.workspace_id = app_workspace_id() and j.id = n.id
      left join agent_sessions s on s.workspace_id = app_workspace_id() and s.id = n.id
      left join lateral (
        select l.person_id from agent_talk_jobs l
         where j.id is null and s.id is null and l.workspace_id = app_workspace_id()
           and l.job_id = n.id and l.talk_id = any(${uuids(talks)}) limit 1) l on true
      cross join lateral (select coalesce(j.person_id, s.person_id, l.person_id) as person) o
      cross join (select ${rules} as since offset 0) w
      left join lateral (
        select r.* from agent_job_seen(j.id) r
         where ${mine} and ${rules} is not null and ${isThem(seen)} and (${isAsked} or ${endsHidden}) offset 0) r on true
     where j.id is not null or (n.id = any(${uuids(named)}) and o.person is not null) order by n.id`);
}

/** Everybody in `ids`, each once, also somebody who left: their agents' talks stay. */
async function peopleRows(tx: Tx, { me }: Seen, ids: string[]): Promise<BoardPerson[]> {
  if (ids.length === 0) return [];
  return tx.execute<BoardPerson>(sql`
    select n.id, coalesce(p.display_name, ${WHO_LEFT}) as name, n.id = ${me} as me
      from unnest(${uuids(ids)}) n (id) left join principals p on p.id = n.id order by n.id`);
}

function talkOf(row: TalkRow, open: Open, line: string | null): BoardTalk {
  const { id, state, jobs, messages, starred, unread, done } = row;
  return {
    id,
    state,
    stateAt: iso(row.stateAt),
    title: open('agent_talks.title_enc', id, row.titleEnc) || line,
    detail: open('agent_talks.detail_enc', id, row.detailEnc),
    jobs,
    messages,
    firstAt: iso(row.firstAt),
    lastAt: iso(row.lastAt),
    ask: null,
    starred,
    unread,
    done,
  };
}

function messageOf(row: MessageRow, open: Open): BoardMessage {
  const { id, kind, from, person, to } = row;
  const text = open(TEXT_COLUMN, id, row.textEnc);
  return { id, kind, from, person, to: [to], at: iso(row.at), text };
}

const TASK_COLUMN = 'agent_sessions.task_enc';
/** What a job is called before its first summary. */
const labelOf = (task: string | null, address: string | null): string =>
  words(task, 3) || address || 'A job';

function agentOf(row: AgentRow, open: Open, label: string | undefined): BoardAgent {
  const { id, address, job, ended } = row;
  const lead = id === job;
  const task = lead && label ? null : open(TASK_COLUMN, id, row.taskEnc);
  const name = lead ? `${label ?? labelOf(task, address)} lead` : words(task, 4) || address;
  return { id, address, name, lead, job, ...(ended ? { ended: true as const } : {}) };
}

function jobOf(
  row: JobRow,
  open: Open,
  person = WHO_LEFT,
  talks: Pick<BoardTalk, 'jobs' | 'lastAt'>[],
): BoardJob {
  const { id, helpers } = row;
  const [label, title] = [
    open('agent_jobs.label_enc', id, row.labelEnc),
    open('agent_jobs.title_enc', id, row.titleEnc),
  ];
  const task = label && title ? null : open(TASK_COLUMN, id, row.taskEnc);
  const theirs = `A job of ${person === WHO_LEFT ? 'someone who left' : person}`;
  // Of one the reader may not read, no more than the talks say that name it.
  const inTalks = talks.filter(({ jobs }) => jobs.includes(id)).map(({ lastAt }) => lastAt);
  const lastAt = iso(row.lastAt ?? inTalks.sort().at(-1) ?? row.startedAt ?? new Date(0));
  return {
    id,
    label:
      label ||
      (row.ruled || !(row.open || task || row.address) ? theirs : labelOf(task, row.address)),
    title: title || task,
    person: row.person,
    state: row.done ? 'done' : 'running',
    startedAt: iso(row.startedAt ?? lastAt),
    endedAt: row.endedAt && iso(row.endedAt),
    lastAt,
    now: open('agent_jobs.now_enc', id, row.nowEnc),
    helpers,
    needs: null,
  };
}
