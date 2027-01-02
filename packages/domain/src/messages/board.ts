import {
  type AGENT_TALK_SHELVES,
  type Caller,
  literal,
  type Tx,
  withPrincipal,
} from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import { decodeCursor, encodeCursor } from '../memories/list.ts';
import type { Ctx } from '../types.ts';
import { boardCaller, boardPerson, noJob, noTalk } from './board-caller.ts';
import {
  holdsKeys,
  isOpen,
  isSent,
  names,
  type Seen,
  type Shown,
  seenAt,
  showBoard,
  tellsJob,
  WHO_LEFT,
} from './board-rows.ts';
import type {
  Board,
  BoardHelper,
  BoardJobPage,
  BoardList,
  BoardMessage,
  BoardNames,
  BoardNotesLine,
  BoardNotesPage,
  BoardPerson,
  BoardTalk,
  BoardTalkPage,
} from './board-types.ts';
import { answersOn, ownAnswers } from './person.ts';
import { looksEnded } from './sessions.ts';

// Which rows a board answer shows, in what order and how many; how a row looks is board-rows.ts. One
// transaction per answer, independent statements together. Who may read what is the tables' policies
// (421-agent-talks.sql). Passing an id as a value, not a function, and leaving out early what a policy would
// leave out later lets Postgres use the indexes.

type List = 'all' | 'needs' | 'waiting' | 'between' | 'inside' | 'starred' | 'done';
type TalksInput = {
  list: List;
  person?: string | undefined;
  job?: string | undefined;
  cursor?: string | undefined;
  limit: number;
};
/**
 * The reader: `me` is the person, also when their agent asks. `ruled`: an access rule is on, so what they
 * read as a participant is its own list (ownTalks), as it is while they are in a private one (`shut`).
 * `behind`: the newest message of a talk they are in is not for them. `lost`: they no longer hold the keys of
 * the message they know a talk by. `unruled`: a rule was removed, and what it refused stays refused
 * (agent_rules_went).
 */
type Reader = {
  workspace: SQL;
  me: string;
  /** The person `me` themself. An agent of the workspace counts as one, and reads all of a talk or nothing. */
  isThem: boolean;
  ruled: boolean;
  unruled: boolean;
  shut: boolean;
  behind: boolean;
  lost: boolean;
  seen: Seen;
  caller: Caller;
};
/** A row that was found. `at` is its place in time as a cursor has it, `notes` only of a job. */
type Line = { id: string; at: string; notes: number | null };
type Page = Omit<BoardList<unknown>, 'data'> & { rows: Line[] };

/** How far one list looks for rows to show, for each index range it reads. */
const WALK = 500;
const COUNT_MAX = 99;
const TALK_PAGE = 200;
const FIRST = { waiting: 20, between: 20, inside: 5, notes: 5, jobTalks: 20 };

const uuid = (id: string): SQL => sql`${literal(id.toLowerCase())}::uuid`;
const iso = (time: string | Date): string => new Date(time).toISOString();
/** A time as a cursor has it. Only on the few rows of a page: Postgres makes it before it sorts. */
const cursorAt = (column: SQL): SQL =>
  sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// A cursor says which kind of list it is from: a job's place in time means nothing among talks.
type CursorKind = 'talks' | 'jobs' | 'messages' | 'notes';
const cursorOf = (kind: CursorKind, row: { at: string; id: string }): string =>
  `${kind}.${encodeCursor(row.at, row.id)}`;
/** The condition for rows older than the cursor's, nothing for the first page. */
function before(kind: CursorKind, cursor: string | undefined, at: SQL, id: SQL): SQL {
  if (!cursor) return sql``;
  const from = cursor.startsWith(`${kind}.`) ? decodeCursor(cursor.slice(kind.length + 1)) : null;
  if (!from) throw new DomainError('invalid_request', 'cursor is not valid');
  return sql`and (${at}, ${id}) < (${literal(from.at)}::timestamptz, ${uuid(from.id)})`;
}

/** The reader knows the talk of row `l` in agent_talk_jobs by a message that they may not read any more. */
const LOST = sql`(l.seen_keys is not null and not ${holdsKeys})`;

/** One transaction as the caller, once the workspace has messages on. */
const onBoard = <T>(
  ctx: Ctx,
  caller: Caller,
  run: (tx: Tx, reader: Reader) => Promise<T>,
): Promise<T> =>
  withPrincipal(ctx.db, caller, async (tx) => {
    const workspace = uuid(caller.workspaceId);
    const mine = sql`l.workspace_id = ${workspace} and l.person_id = r.me`;
    const [row] = await tx.execute<{
      on: boolean;
      me: string;
      isThem: boolean;
      rules: string | null;
      unruled: boolean;
      shut: boolean;
      behind: boolean;
      lost: boolean;
    }>(sql`
      select w.agent_messages as on, r.me, agent_own(r.me, app_acts_as()) as "isThem", r.rules::text as rules,
             r.unruled,
             exists (select 1 from agent_talk_jobs l where ${mine} and l.shut) as shut,
             exists (select 1 from agent_talk_jobs l where ${mine} and l.seen_at < l.last_at) as behind,
             exists (select 1 from agent_talk_jobs l where ${mine} and ${LOST}) as lost
        from workspaces w cross join lateral (
          select message_person() as me, agent_rules_since() as rules, agent_rules_went() as unruled offset 0) r
       where w.id = ${workspace}`);
    if (!row?.on) throw new DomainError('not_found', 'Agent messages are off');
    const { me, isThem, shut, unruled } = row;
    // These say what the person knows. Their agent gets no talk that it reads in part.
    const [behind, lost] = [isThem && row.behind, isThem && row.lost];
    const ruled = row.rules !== null;
    const rules = row.rules === null ? sql`null` : literal(row.rules);
    const newest = !ruled && !behind && !lost;
    const seen = { me: uuid(me), rules: sql`${rules}::timestamptz`, newest };
    return run(tx, { workspace, me, isThem, ruled, unruled, shut, behind, lost, seen, caller });
  });

/**
 * Rows come newest first. A talk or job can be in two ranges, `twice` true where it does not count. `walk`:
 * they come in index order and are read until the page and its count are filled, at most WALK; other ranges
 * are few and read whole. `rows` gets a condition for `at`: nothing older than where an earlier range
 * stopped.
 */
type Range = { rows: (reach: (at: SQL) => SQL) => SQL; walk: boolean };

const NEWEST = sql`order by last_at desc, id desc`;
/**
 * The newest access rule's time as a subselect: with the value itself and stale statistics Postgres expects
 * no row and reads the whole table.
 */
const since = ({ rules }: Seen): SQL => sql`(select ${rules})`;

/**
 * One page of the `fit` rows of `ranges`, newest first. A walked range can stop while others go on: the page
 * ends at the newest place where one stopped, as below it rows are missing.
 */
async function pageOf(
  tx: Tx,
  kind: CursorKind,
  input: { ranges: Range[]; fit: SQL; limit: number },
): Promise<Page> {
  const { ranges, fit, limit } = input;
  const walk = sql.raw(String(WALK));
  const enough = sql.raw(String(COUNT_MAX + 2));
  const name = (i: number) => sql.raw(`range_${i}`);
  const all = (n: number) =>
    sql.join(
      ranges.slice(0, n).map((_, i) => sql`select * from ${name(i)}`),
      sql` union all `,
    );
  const read = ranges.map(({ rows, walk: walked }, i) => {
    const reach = (at: SQL) =>
      i === 0
        ? sql``
        : sql`and ${at} >= (select coalesce(max(last_at), '-infinity') from (${all(i)}) r where n = ${walk} or fitting = ${enough})`;
    const fits = sql`
      select t.id, t.last_at, t.notes, not t.twice and ${fit} as fits
        from (${rows(reach)} ${walked ? sql`${NEWEST} limit ${walk}` : sql``}) t ${walked ? NEWEST : sql``} offset 0`;
    // Postgres stops reading at a condition on a count that only grows, where the order is said each time:
    // else it sorts, and reads all of them first.
    return walked
      ? sql`${name(i)} as materialized (
          select * from (
            select t.*, row_number() over newest as n, count(*) filter (where t.fits) over newest as fitting
              from (${fits}) t window newest as (${NEWEST} rows unbounded preceding)) t
           where fitting <= ${enough})`
      : sql`${name(i)} as materialized (select t.*, 0::bigint as n, 0::bigint as fitting from (${fits}) t)`;
  });
  const rows = await tx.execute<Line & { what: 'page' | 'stop' }>(sql`
    with ${sql.join(read, sql`, `)}, walk as materialized (${all(ranges.length)}),
    stop as (select id, last_at, notes from walk where n = ${walk} ${NEWEST} limit 1),
    page as (
      select t.id, t.last_at, t.notes from walk t
       where t.fits and coalesce((t.last_at, t.id) >= (select last_at, id from stop), true)
       order by t.last_at desc, t.id desc limit ${enough})
    select id, notes, ${cursorAt(sql`last_at`)} as at, 'page' as what from page
    union all
    select id, notes, ${cursorAt(sql`last_at`)}, 'stop' from stop
     order by what, at desc, id desc`);
  const found = rows.filter(({ what }) => what === 'page');
  const stop = rows.find(({ what }) => what === 'stop');
  const shown = found.slice(0, limit);
  const last = found.length > limit ? shown.at(-1) : stop;
  return {
    rows: shown,
    count: Math.min(found.length, COUNT_MAX),
    more: found.length > COUNT_MAX || stop !== undefined,
    nextCursor: last ? cursorOf(kind, last) : null,
  };
}

/** The reader's mark on talk `t`, when it says this. */
const marked = ({ workspace, me }: Reader, says: SQL): SQL => sql`exists (
  select 1 from agent_talk_marks k where k.workspace_id = ${workspace}
     and k.person_id = ${uuid(me)} and k.talk_id = t.id and ${says})`;
const DONE = sql`k.done_at >= t.seen_at`;

type Shelf = (typeof AGENT_TALK_SHELVES)[number];
type Narrow = Pick<TalksInput, 'person' | 'cursor'>;

/**
 * What pageOf and `fit` ask of a talk `t`: `at` its place, `seen` when it was last written in as far as the
 * reader may know, null when they may read nothing in it.
 */
const talkAs = (at: SQL, seen: SQL, twice = sql`false`): SQL => sql`
  t.id, ${at} as last_at, ${seen} as seen_at, t.state, t.crosses, null::int as notes, ${twice} as twice`;
/** One of this person's agents is in `talk`. `beside` keeps two people's rows in one index order. */
const hasAgentOf = (
  { workspace }: Reader,
  person: string | undefined,
  talk: SQL,
  beside = sql``,
): SQL =>
  person === undefined
    ? sql``
    : sql`and exists (
        select 1 from agent_talk_jobs p where p.workspace_id = ${workspace} and p.talk_id = ${talk}
           and p.person_id = ${uuid(person)} and p.job_id is not null ${beside})`;
/** As above, for a row `l` in agent_talk_jobs. */
const linkedTo = (reader: Reader, person: string | undefined): SQL =>
  hasAgentOf(reader, person, sql`l.talk_id`, sql`and p.shelf = l.shelf and p.last_at = l.last_at`);
/**
 * And the reader may know it: in a talk not for everybody a job can be there for a message they may not read.
 */
const knowsAgentOf = ({ workspace, me }: Reader, person: string | undefined, talk: SQL): SQL =>
  person === undefined || person === me
    ? sql`true`
    : sql`exists (
        select 1 from agent_messages m where m.workspace_id = ${workspace} and m.talk_id = ${talk} and ${isSent}
           and ${uuid(person)} in (m.from_person_id, m.to_person_id))`;
/** Both, for a talk `t`. */
const withAgentOf = (reader: Reader, person: string | undefined): SQL => sql`
  ${hasAgentOf(reader, person, sql`t.id`)} and (${isOpen(reader.seen)} or ${knowsAgentOf(reader, person, sql`t.id`)})`;

/** The few talks `t` that are `asked` for, in a lateral or not: all are read, each at the place the reader knows it by. */
const fewTalks = (
  reader: Reader,
  narrow: Narrow,
  asked: { where: SQL; of?: (reach: (at: SQL) => SQL) => SQL },
): Range => {
  const talks = sql`
    select ${talkAs(sql`t.last_at`, seenAt(reader.seen))} from agent_talks t
     where t.workspace_id = ${reader.workspace} and ${asked.where}
           ${withAgentOf(reader, narrow.person)} offset 0`;
  return {
    walk: false,
    rows: (reach) => sql`
      select t.id, t.seen_at as last_at, t.seen_at, t.state, t.crosses, t.notes, t.twice
        from ${asked.of ? sql`(${asked.of(reach)}) f cross join lateral (${talks}) t` : sql`(${talks}) t`}
       where true ${before('talks', narrow.cursor, sql`t.seen_at`, sql`t.id`)}`,
  };
};

/** What pageOf and `fit` ask of a talk, by its row `l`: the columns of its shelf say its state too. */
const linkAs = (twice: SQL): SQL => sql`
  l.talk_id as id, l.at as last_at, l.at as seen_at,
  case when l.shelf = 'waiting' then 'waiting' else 'open' end as state,
  l.shelf = 'between' as crosses, null::int as notes, ${twice} as twice`;
/** Everybody who holds its keys may read talk `t` by now, asked for a row `l` that is not enough to say so. */
const openTalk = ({ workspace, seen }: Reader, asked = sql`l.shut`): SQL => sql`
  left join lateral (
    select ${isOpen(seen)} as open from agent_talks t
     where ${asked} and t.workspace_id = ${workspace} and t.id = l.talk_id offset 0) t on true`;
const isFresh = (seen: Seen): SQL => sql`l.access_checked_at >= ${since(seen)}`;

/** The talks of a job, or of one person's agents, that everybody may read by now. A person can have two jobs in one. */
const openTalks = (reader: Reader, cursor: string | undefined, where: SQL): Range => ({
  walk: true,
  rows: (reach) => sql`
    select ${linkAs(sql`false`)}
      from (select distinct on (l.last_at, l.talk_id) l.talk_id, l.last_at as at, l.shut, l.shelf
              from agent_talk_jobs l
             where l.workspace_id = ${reader.workspace} and ${where} ${reader.ruled ? sql`and ${isFresh(reader.seen)}` : sql``}
                   ${reach(sql`l.last_at`)} ${before('talks', cursor, sql`l.last_at`, sql`l.talk_id`)}
             order by l.last_at desc, l.talk_id desc) l ${openTalk(reader)}
     where not l.shut or t.open`,
});
/**
 * The reader's rows in a job's talks, starting at the job, whose talks are few. `which` is asked of the job's
 * row, `reach` of its last message, as nobody knows a talk by a newer one.
 */
const ownRowsOf = ({ workspace, me }: Reader, job: SQL, which: SQL): SQL => sql`(
  select o.*, l.person_id = ${uuid(me)} as of_me from agent_talk_jobs l join agent_talk_jobs o on o.talk_id = l.talk_id
   where l.workspace_id = ${workspace} and l.job_id = ${job} and ${which}
     and o.workspace_id = ${workspace} and o.person_id = ${uuid(me)} offset 0) l`;
/**
 * The talks the reader is in that not everybody may read, at the place they know them by (agent_talk_jobs). A
 * talk everybody may read stands in the list by its last message and does not count here. `by`: the place and
 * shelf columns an index has in this order. A workspace agent gets all of a talk or nothing, so the talk's
 * own row decides.
 */
const ownTalks = (
  reader: Reader,
  { person, cursor }: Narrow,
  { by, where, job }: { by: 'talk' | 'seen'; where: SQL; job?: SQL },
): Range[] => {
  const { workspace, me, isThem, ruled, shut, lost, seen } = reader;
  if (!ruled && !shut) return [];
  const [at, shelf] =
    by === 'talk' ? [sql`l.last_at`, sql`l.shelf`] : [sql`l.seen_at`, sql`l.seen_shelf`];
  const isShut = ruled ? sql`(l.shut or ${isFresh(seen)} is not true)` : sql`l.shut`;
  const from = (reach: (at: SQL) => SQL) =>
    job ? ownRowsOf(reader, job, sql`${isShut} ${reach(sql`l.last_at`)}`) : sql`agent_talk_jobs l`;
  const range: Range = {
    walk: true,
    rows: (reach) => sql`
      select ${linkAs(sql`coalesce(t.open, false)`)}
        from (select distinct on (${at}, l.talk_id) l.talk_id, ${at} as at, l.shut, ${shelf} as shelf from ${from(reach)}
               where l.workspace_id = ${workspace} and l.person_id = ${uuid(me)} and ${where}
                     and ${isShut} ${lost ? sql`and not ${LOST}` : sql``}
                     ${reach(at)} ${before('talks', cursor, at, sql`l.talk_id`)}
                     ${person === me ? sql`and l.job_id is not null` : linkedTo(reader, person)}
               order by ${at} desc, l.talk_id desc) l ${openTalk(reader, isThem ? undefined : sql`true`)}
       where ${knowsAgentOf(reader, person, sql`l.talk_id`)} ${isThem ? sql`` : sql`and t.open is not null`}`,
  };
  return [range];
};
/**
 * Talks whose newest message for the reader they may no longer read: an older one gives their place. Costly,
 * so only for those that could be on the page.
 */
const lostTalks = (reader: Reader, narrow: Narrow, where: SQL, job?: SQL): Range[] => {
  const { workspace, me, lost, seen } = reader;
  if (!lost) return [];
  const of = (reach: (at: SQL) => SQL) => sql`
    select l.talk_id from ${job ? ownRowsOf(reader, job, sql`true ${reach(sql`l.last_at`)}`) : sql`agent_talk_jobs l`}
     where l.workspace_id = ${workspace} and l.person_id = ${uuid(me)} and ${LOST} and ${where}
           ${reach(sql`l.seen_at`)} group by l.talk_id`;
  return [fewTalks(reader, narrow, { of, where: sql`t.id = f.talk_id and not ${isOpen(seen)}` })];
};
/** The talks on one shelf that everybody may read by now. */
const talksOn = (reader: Reader, cursor: string | undefined, shelf: Shelf): Range => {
  const { workspace, ruled, seen } = reader;
  const on = {
    waiting: sql`t.state = 'waiting'`,
    between: sql`t.crosses`,
    inside: sql`not t.crosses`,
  }[shelf];
  const twice = shelf === 'waiting' ? undefined : sql`t.state = 'waiting'`;
  return {
    walk: true,
    rows: (reach) => sql`
      select ${talkAs(sql`t.last_at`, sql`t.last_at`, twice)} from agent_talks t
       where t.workspace_id = ${workspace} and t.audience_id = ${workspace} and ${on}
             ${ruled ? sql`and t.access_checked_at >= ${since(seen)}` : sql``} and ${isOpen(seen)}
             ${reach(sql`t.last_at`)} ${before('talks', cursor, sql`t.last_at`, sql`t.id`)}`,
  };
};

/**
 * The talks on these shelves the reader may read (with `person`, with one of their agents in them): what
 * everybody may read by now, and what the reader may as a participant, at the place they know it by, or its
 * place would tell of a message to somebody else.
 */
function talksFor(reader: Reader, narrow: Narrow, shelves: Shelf[]): Range[] {
  const { behind, isThem } = reader;
  const { person, cursor } = narrow;
  const named = (shelf: Shelf) => sql.raw(`'${shelf}'`);
  return [
    ...shelves.flatMap((shelf) => [
      person === undefined
        ? talksOn(reader, cursor, shelf)
        : openTalks(
            reader,
            cursor,
            sql`l.person_id = ${uuid(person)} and l.shelf = ${named(shelf)} and l.job_id is not null`,
          ),
      ...ownTalks(reader, narrow, {
        by: 'talk',
        where: sql`l.shelf = ${named(shelf)} ${isThem ? sql`and l.seen_at >= l.last_at` : sql``}`,
      }),
      ...(behind
        ? ownTalks(reader, narrow, {
            by: 'seen',
            where: sql`l.seen_shelf = ${named(shelf)} and l.seen_at < l.last_at`,
          })
        : []),
    ]),
    ...lostTalks(reader, narrow, sql`l.seen_shelf in (${sql.join(shelves.map(named), sql`, `)})`),
  ];
}

/** The talks of a job, as talksFor finds those of the shelves. */
function talksOfJob(reader: Reader, narrow: Narrow, job: string): Range[] {
  const { isThem, seen } = reader;
  const { person, cursor } = narrow;
  const of = uuid(job);
  return [
    openTalks(reader, cursor, sql`l.job_id = ${of} ${linkedTo(reader, person)}`),
    ...ownTalks(reader, narrow, {
      by: isThem ? 'seen' : 'talk',
      job: of,
      where: isThem
        ? sql`l.seen_at is not null and ${tellsJob(seen, of, sql`l.of_me`)}`
        : sql`true`,
    }),
    ...lostTalks(reader, narrow, tellsJob(seen, of, sql`l.of_me`), of),
  ];
}

/**
 * The ids of one list of talks. needs, waiting, between and inside never share a talk; `all` is whatever is
 * not done. Of a job, `also` is its newest talk that needs the reader.
 */
function talkPage(tx: Tx, reader: Reader, input: TalksInput): Promise<Page> {
  const { list, job, cursor, limit } = input;
  const { workspace, me, seen } = reader;
  const isUndone = sql`not ${marked(reader, DONE)}`;
  const rest = sql`t.state <> 'waiting' and ${isUndone}`;
  const fits: Record<List, SQL> = {
    all: job ? sql`true` : isUndone, // a job's page shows all its talks
    needs: sql`false`, // no talk needs a person: the list is empty
    waiting: sql`t.state = 'waiting' and ${isUndone}`,
    between: sql`t.crosses and ${rest}`,
    inside: sql`not t.crosses and ${rest}`,
    starred: marked(reader, sql`k.starred_at is not null`),
    done: job ? marked(reader, DONE) : sql`t.seen_at <= t.last_at`, // its place in that list is when it was marked
  };
  const fit = sql`t.seen_at is not null and ${fits[list]}`;
  const page = (ranges: Range[]) => pageOf(tx, 'talks', { ranges, fit, limit });

  if (job) return page(talksOfJob(reader, input, job));
  if (list === 'starred') return page([starredTalks(reader, input)]);
  if (list === 'done') {
    // Marked done up to its last message: one that was written in since is not done any more.
    return page([
      {
        walk: true,
        rows: () => sql`
          select k.talk_id as id, k.done_at as last_at, t.seen_at, t.state, t.crosses, t.notes, t.twice
            from agent_talk_marks k cross join lateral (
              select ${talkAs(sql`t.last_at`, seenAt(seen))} from agent_talks t
               where t.workspace_id = ${workspace} and t.id = k.talk_id
                     ${withAgentOf(reader, input.person)} offset 0) t
           where k.workspace_id = ${workspace} and k.person_id = ${uuid(me)} and k.done_at is not null
                 ${before('talks', cursor, sql`k.done_at`, sql`k.talk_id`)}`,
      },
    ]);
  }
  if (list === 'needs') return page([fewTalks(reader, input, { where: sql`false` })]);
  // In `all` too a waiting talk comes by its own shelf.
  const shelves: Shelf[] = list === 'all' ? ['waiting', 'between', 'inside'] : [list];
  return page(talksFor(reader, input, shelves));
}
const starredTalks = (reader: Reader, narrow: Narrow): Range =>
  fewTalks(reader, narrow, {
    of: () => sql`
      select k.talk_id from agent_talk_marks k
       where k.workspace_id = ${reader.workspace} and k.person_id = ${uuid(reader.me)}
         and k.starred_at is not null`,
    where: sql`t.id = f.talk_id`,
  });

/** The jobs with routine notes: of the reader's own all notes count, of somebody else's the open ones. */
function notesPage(
  tx: Tx,
  { workspace, me, isThem, ruled, seen }: Reader,
  input: { person?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<Page> {
  const { person, cursor, limit } = input;
  const older = (at: SQL) => before('jobs', cursor, at, sql`j.id`);
  const own: Range['rows'] = (reach) => sql`
    select j.id, j.last_note_at as last_at, j.notes, false as twice from agent_jobs j
     where j.workspace_id = ${workspace} and j.person_id = ${uuid(me)} and j.notes > 0
           ${reach(sql`j.last_note_at`)} ${older(sql`j.last_note_at`)}`;
  // The reader's own jobs are read among the others and left out later, or a reader with nearly all jobs
  // walks every one. A workspace agent gets of its person's jobs what everybody gets.
  const others: Range['rows'] = (reach) => sql`
    select j.id, j.open_last_note_at as last_at, j.open_notes as notes, ${isThem ? sql`j.person_id = ${uuid(me)}` : sql`false`} as twice
      from agent_jobs j
     where j.workspace_id = ${workspace} and j.open_notes > 0 ${reach(sql`j.open_last_note_at`)} ${older(sql`j.open_last_note_at`)}
           ${ruled ? sql`and j.access_checked_at >= ${since(seen)}` : sql``}
           ${person ? sql`and j.person_id = ${uuid(person)}` : sql``}`;
  const all = isThem ? [own, others] : [others];
  const ranges = person === undefined ? all : [person === me && isThem ? own : others];
  return pageOf(tx, 'jobs', {
    ranges: ranges.map((rows) => ({ rows, walk: true })),
    fit: sql`true`,
    limit,
  });
}

const talkList = ({ rows, ...page }: Page, shown: Shown): BoardList<BoardTalk> => ({
  data: rows.flatMap(({ id }) => shown.talks.get(id) ?? []),
  ...page,
});
const notesList = ({ rows, ...page }: Page, shown: Shown): BoardList<BoardNotesLine> => ({
  data: rows.flatMap(({ id, notes, at }) => {
    if (!shown.jobs.has(id)) return [];
    // Of the reader's own job without what they may not read any more (agent_job_seen).
    const counts = shown.counts.get(id);
    if (counts?.notes === 0) return [];
    const text = shown.summaries.get(id)?.parts.map((part) => part.text) ?? [];
    return [
      {
        job: id,
        notes: counts?.notes ?? notes ?? 0,
        lastAt: counts?.lastNoteAt ?? iso(at),
        text: text.join('') || null,
      },
    ];
  }),
  ...page,
});
const idsOf = (page: Page): string[] => page.rows.map(({ id }) => id);

/** GET agent-board: the first lines of every list on the message board. `person`: whose agents. */
export async function getBoard(
  ctx: Ctx,
  caller: Caller,
  input: { person?: string | undefined },
): Promise<Board> {
  boardCaller(caller);
  const person = input.person?.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const talks = (list: 'waiting' | 'between' | 'inside') =>
      talkPage(tx, reader, { list, person, limit: FIRST[list] });
    const [looks, olderMessages, waiting, between, inside, notes, starred, people] =
      await Promise.all([
        visit(tx, reader, person === undefined),
        stillLooking(tx, reader),
        talks('waiting'),
        talks('between'),
        talks('inside'),
        notesPage(tx, reader, { person, limit: FIRST.notes }),
        countStarred(tx, reader, { person }),
        peopleWithJobs(tx, reader),
      ]);
    const shown = await showBoard(
      tx,
      ctx,
      caller,
      {
        talks: [waiting, between, inside].flatMap(idsOf),
        jobs: idsOf(notes),
      },
      reader.seen,
    );
    const named = names(shown);
    const everybody = new Map([...people, ...named.people].map((one) => [one.id, one]));
    return {
      ...looks,
      olderMessages,
      needs: { data: [], count: 0, more: false, nextCursor: null },
      waiting: talkList(waiting, shown),
      between: talkList(between, shown),
      inside: talkList(inside, shown),
      notes: notesList(notes, shown),
      starred,
      jobs: named.jobs,
      people: [...everybody.values()],
    };
  });
}

/**
 * Said while messages from before an access rule are judged (older.ts), to a person only: an agent is not
 * told what it may not read.
 */
const OLDER = 'Still looking at old messages: more may follow.';
async function stillLooking(tx: Tx, { ruled, caller }: Reader): Promise<string | null> {
  if (!ruled || caller.kind !== 'user') return null;
  const [row] = await tx.execute<{ wait: boolean }>(sql`select agent_older_wait() as wait`);
  return row?.wait ? OLDER : null;
}

/**
 * Since when the reader looks: the end of the visit before, else a day ago; `looked` whether there was one. A
 * visit ends 30 minutes after its last look. Only a person's look at the whole board is recorded.
 */
async function visit(
  tx: Tx,
  { workspace, me, caller }: Reader,
  whole: boolean,
): Promise<Pick<Board, 'since' | 'looked'>> {
  const ended = sql`v.seen_at < now() - interval '30 minutes'`;
  const since = sql`case when ${ended} then v.seen_at else v.since end`;
  const looked = sql`v.looked or ${ended}`;
  const dayAgo = sql`now() - interval '1 day'`;
  const looks = caller.kind === 'user';
  const [row] = await tx.execute<{ since: string; looked: boolean }>(
    looks && whole
      ? sql`
        insert into agent_board_visits as v (workspace_id, person_id, since, looked)
        values (${workspace}, ${uuid(me)}, ${dayAgo}, false)
        on conflict (workspace_id, person_id) do update
          set since = ${since}, looked = ${looked}, seen_at = now()
        returning since, looked`
      : sql`
        select coalesce(${since}, ${dayAgo}) as since, coalesce(${looked}, false) as looked
          from (select 1) one left join agent_board_visits v
            on v.workspace_id = ${workspace} and v.person_id = ${uuid(me)} and ${looks ? sql`true` : sql`false`}`,
  );
  return { since: iso(row?.since as string), looked: row?.looked === true };
}

async function countStarred(tx: Tx, reader: Reader, narrow: Narrow): Promise<Board['starred']> {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select 1 from (${starredTalks(reader, narrow).rows(() => sql``)}) t where t.seen_at is not null
       limit ${sql.raw(String(COUNT_MAX + 1))}) starred`);
  const n = row?.n ?? 0;
  return { count: Math.min(n, COUNT_MAX), more: n > COUNT_MAX };
}

/** Everybody with a job the reader may see: whom the page offers as a filter. */
async function peopleWithJobs(
  tx: Tx,
  { workspace, me, ruled, seen }: Reader,
): Promise<BoardPerson[]> {
  // From one person to the next in the index: asked any other way, Postgres reads every job.
  const next = (after: SQL) => sql`
    select j.person_id from agent_jobs j where j.workspace_id = ${workspace} ${after}
           ${ruled ? sql`and j.access_checked_at >= ${since(seen)}` : sql``}
     order by j.person_id limit 1`;
  // Their own are theirs to see, also before the rule was asked about them.
  const mine = sql`from agent_jobs j where j.workspace_id = ${workspace} and j.person_id = ${uuid(me)}
                    order by j.access_checked_at limit 1`;
  return tx.execute<BoardPerson>(sql`
    with recursive owner (id) as (
      (${next(sql``)})
      union all
      select (${next(sql`and j.person_id > o.id`)}) from owner o where o.id is not null)
    select o.id, coalesce(p.name, ${WHO_LEFT}) as name, o.id = ${uuid(me)} as me
      from (select id from owner where id is not null
            ${ruled ? sql`union (select j.person_id ${mine})` : sql``}) o
      left join lateral (
        select p.display_name as name from principals p where p.id = o.id offset 0) p on true
     order by o.id`);
}

/** GET agent-board/talks: one list of talks, a page at a time. */
export async function listTalks(
  ctx: Ctx,
  caller: Caller,
  input: TalksInput,
): Promise<BoardList<BoardTalk> & BoardNames> {
  boardCaller(caller);
  const person = input.person?.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const page = await talkPage(tx, reader, { ...input, person });
    const shown = await showBoard(tx, ctx, caller, { talks: idsOf(page) }, reader.seen);
    return { ...talkList(page, shown), ...names(shown) };
  });
}

/** GET agent-board/talks/{talk}: a talk with its messages, the newest 200 or those before a cursor. */
export async function getTalk(
  ctx: Ctx,
  caller: Caller,
  input: { talk: string; cursor?: string | undefined },
): Promise<BoardTalkPage> {
  boardCaller(caller);
  const id = input.talk.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const { ids, nextCursor } = await messagePage(tx, reader, 'messages', {
      of: sql`m.talk_id = ${uuid(id)}`,
      cursor: input.cursor,
      limit: TALK_PAGE,
    });
    // What became of the person's own words an access rule checks, for them alone: the answers among this
    // page's messages. Also after the rule is removed: words it refused never went out. With no rule ever
    // there are none to ask for.
    const oldest = nextCursor ? ids.at(-1) : undefined;
    const own =
      (reader.ruled || reader.unruled) && caller.kind === 'user'
        ? await ownAnswers(
            tx,
            reader.me,
            id,
            sql`${before('messages', input.cursor, sql`m.created_at`, sql`m.id`)} ${
              oldest
                ? sql`and m.created_at >= (select o.created_at from agent_messages o
                                            where o.workspace_id = ${reader.workspace} and o.id = ${uuid(oldest)})`
                : sql``
            }`,
          )
        : [];
    const agents = own.flatMap(({ missing }) => missing.map(({ agent }) => agent));
    const shown = await showBoard(
      tx,
      ctx,
      caller,
      // Of each answer one copy too, for its words: no message of the page has those that nobody got.
      { talks: [id], messages: [...ids, ...own.map(({ row }) => row)], agents },
      reader.seen,
    );
    const talk = shown.talks.get(id);
    if (!talk) throw noTalk();
    const copies = new Map<string, string>();
    const messages = together(
      ids.reverse().flatMap((id) => shown.messages.get(id) ?? []),
      copies,
    );
    return {
      talk,
      messages,
      olderCursor: nextCursor,
      agents: [...shown.agents.values()],
      ...names(shown),
      ...(own.length > 0 ? { answers: answersOn(own, messages, copies, shown.messages) } : {}),
    };
  });
}

/** One page of the ids of messages, newest first. */
async function messagePage(
  tx: Tx,
  { workspace }: Reader,
  kind: 'messages' | 'notes',
  input: { of: SQL; cursor: string | undefined; limit: number },
): Promise<{ ids: string[]; nextCursor: string | null }> {
  const { of, cursor, limit } = input;
  const older = before(kind, cursor, sql`m.created_at`, sql`m.id`);
  const rows = await tx.execute<{ id: string; at: string }>(sql`
    select p.id, ${cursorAt(sql`p.created_at`)} as at from (
      select m.id, m.created_at from agent_messages m
       where m.workspace_id = ${workspace} and ${of} and ${isSent} ${older}
       order by m.created_at desc, m.id desc limit ${sql.raw(String(limit + 1))}) p
     order by p.created_at desc, p.id desc`);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return { ids: page.map(({ id }) => id), nextCursor: last ? cursorOf(kind, last) : null };
}

const COPIES_WITHIN = 10 * 60_000;
/**
 * Oldest first. The same words from one sender to different agents, consecutive and within 10 minutes, are
 * one message at the time of the last, as the page marks a talk read up to it. The same words to an agent
 * that had them already are another message. `copies` maps each merged id to the one it went into.
 */
function together(messages: BoardMessage[], copies?: Map<string, string>): BoardMessage[] {
  const shown: BoardMessage[] = [];
  let since = 0;
  const words = ({ from, person, kind, text }: BoardMessage) =>
    JSON.stringify([from, person, kind, text]);
  for (const message of messages) {
    const last = shown.at(-1);
    const isCopy =
      last !== undefined &&
      last.text !== null && // of two deleted ones nobody knows whether they said the same
      words(last) === words(message) &&
      !message.to.some((agent) => last.to.includes(agent)) &&
      Date.parse(message.at) - since <= COPIES_WITHIN;
    if (isCopy) {
      last.to.push(...message.to);
      last.at = message.at;
      copies?.set(message.id, last.id);
    } else {
      shown.push({ ...message, to: [...message.to] });
      since = Date.parse(message.at);
    }
  }
  return shown;
}

/**
 * PUT agent-board/talks/{talk}/mark: the reader's marks. One left out stays. `seen` is the newest time the
 * page showed: done and read go that far, so what came since stays unread.
 */
export async function markTalk(
  ctx: Ctx,
  caller: Caller,
  input: {
    talk: string;
    done?: boolean | undefined;
    starred?: boolean | undefined;
    read?: boolean | undefined;
    seen?: string | undefined;
  },
): Promise<Pick<BoardTalk, 'done' | 'starred' | 'unread'>> {
  boardPerson(caller);
  const { talk, done, starred, read, seen } = input;
  return onBoard(ctx, caller, async (tx, { workspace, me, seen: by }) => {
    // Never past the last message this statement sees, or one on its way would be hidden. Times go out in
    // milliseconds but the table has microseconds, so `seen` covers its whole millisecond. A tab showing less
    // takes nothing back.
    const upTo = seen
      ? sql`least(last_at, date_trunc('milliseconds', ${literal(seen)}::timestamptz) + interval '999 microseconds')`
      : sql`last_at`;
    const time = (is: boolean | undefined, at: SQL) => (is ? at : sql`null::timestamptz`);
    const given = [
      done !== undefined &&
        sql`done_at = ${done ? sql`greatest(k.done_at, excluded.done_at)` : sql`null`}`,
      starred !== undefined && sql`starred_at = excluded.starred_at`,
      read !== undefined &&
        sql`read_at = ${read ? sql`greatest(k.read_at, excluded.read_at)` : sql`null`}`,
    ].filter((set) => set !== false);
    const [marks] = await tx.execute<Pick<BoardTalk, 'done' | 'starred' | 'unread'>>(sql`
      with t as materialized (
        select * from (
          select t.id, ${seenAt(by)} as last_at from agent_talks t
           where t.workspace_id = ${workspace} and t.id = ${uuid(talk)} offset 0) t where t.last_at is not null),
      k as (
        insert into agent_talk_marks as k (workspace_id, person_id, talk_id, done_at, starred_at, read_at)
        select ${workspace}, ${uuid(me)}, id, ${time(done, upTo)}, ${time(starred, sql`now()`)},
               ${time(read, upTo)} from t
        on conflict (person_id, talk_id) do update set ${sql.join(given, sql`, `)}
        returning done_at, starred_at, read_at)
      select coalesce(k.done_at >= t.last_at, false) as done, k.starred_at is not null as starred,
             coalesce(k.read_at < t.last_at, true) as unread from t cross join k`);
    if (!marks) throw noTalk();
    return { done: marks.done, starred: marks.starred, unread: marks.unread };
  });
}

/** GET agent-board/jobs: the jobs with routine notes, one line for each. */
export async function listJobs(
  ctx: Ctx,
  caller: Caller,
  input: { person?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<BoardList<BoardNotesLine> & BoardNames> {
  boardCaller(caller);
  const person = input.person?.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const page = await notesPage(tx, reader, { ...input, person });
    const shown = await showBoard(tx, ctx, caller, { jobs: idsOf(page) }, reader.seen);
    return { ...notesList(page, shown), ...names(shown) };
  });
}

type SessionLine = Pick<BoardHelper, 'state'> & {
  id: string;
  last: string | null;
  open: BoardJobPage['open'];
};

/** GET agent-board/jobs/{job}: how a job stands, its helpers and its talks. */
export async function getJob(ctx: Ctx, caller: Caller, id: string): Promise<BoardJobPage> {
  boardCaller(caller);
  const job = id.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const { workspace, me } = reader;
    const [sessions, talks] = await Promise.all([
      // The policy holds inside the lateral too: another person gets the newest one they may read.
      tx.execute<SessionLine>(sql`
        select s.id, m.id as last,
               case when coalesce(${looksEnded(sql`s`, sql`r`)}, false) then 'done' else 'running' end as state,
               case when s.id = ${uuid(job)} and s.person_id = ${uuid(me)}
                    then json_build_object('harness', s.harness, 'session', s.client_session) end as open
          from agent_sessions s
          left join agent_sessions r on r.workspace_id = ${workspace} and r.id = s.root_id
          left join lateral (
            select m.id from agent_messages m
             where m.workspace_id = ${workspace} and m.from_id = s.id and s.id <> ${uuid(job)} and ${isSent}
             order by m.created_at desc, m.id desc limit 1) m on true
         where s.workspace_id = ${workspace} and s.job_id = ${uuid(job)}
         order by s.started_at, s.id`),
      talkPage(tx, reader, { list: 'all', job, limit: FIRST.jobTalks }),
    ]);
    const helpers = sessions.filter(({ id }) => id !== job);
    const shown = await showBoard(
      tx,
      ctx,
      caller,
      {
        jobs: [job],
        talks: idsOf(talks),
        messages: helpers.flatMap(({ last }) => last ?? []),
        agents: [job, ...helpers.map(({ id }) => id)],
        links: true,
      },
      reader.seen,
    );
    const row = shown.jobs.get(job);
    const counts = shown.counts.get(job);
    if (!row || !counts) throw noJob();
    const summary = shown.summaries.get(job);
    return {
      job: row,
      needs: null,
      summary: summary?.parts ?? [],
      summaryMessages: summary?.messages ?? null,
      ...counts,
      open: sessions.find(({ id }) => id === job)?.open ?? null,
      helpers: helpers.map(({ id, state, last }) => {
        const message = last ? shown.messages.get(last) : undefined;
        return { agent: id, state, last: message ? { text: message.text, at: message.at } : null };
      }),
      talks: talkList(talks, shown),
      agents: [...shown.agents.values()],
      ...names(shown),
    };
  });
}

/** GET agent-board/jobs/{job}/notes: the routine notes of a job, or of one agent in it, newest first. */
export async function listNotes(
  ctx: Ctx,
  caller: Caller,
  input: {
    job: string;
    agent?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  },
): Promise<BoardNotesPage> {
  boardCaller(caller);
  const { agent, cursor, limit } = input;
  const job = input.job.toLowerCase();
  return onBoard(ctx, caller, async (tx, reader) => {
    const wrote = agent ? sql`and m.from_id = ${uuid(agent)}` : sql``;
    const of = sql`m.job_id = ${uuid(job)} and m.talk_id is null ${wrote}`;
    const [page, counted] = await Promise.all([
      messagePage(tx, reader, 'notes', { of, cursor, limit }),
      agent
        ? tx.execute<{ n: number }>(sql`
            select count(*)::int as n from (
              select 1 from agent_messages m where m.workspace_id = ${reader.workspace} and ${of} and ${isSent}
               limit ${sql.raw(String(COUNT_MAX + 1))}) notes`)
        : null,
    ]);
    const shown = await showBoard(
      tx,
      ctx,
      caller,
      { jobs: [job], messages: page.ids },
      reader.seen,
    );
    const counts = shown.counts.get(job);
    if (!counts) throw noJob();
    const n = counted ? (counted[0]?.n ?? 0) : counts.notes;
    return {
      data: page.ids.flatMap((id) => shown.messages.get(id) ?? []),
      count: Math.min(n, COUNT_MAX),
      more: n > COUNT_MAX,
      nextCursor: page.nextCursor,
      agents: [...shown.agents.values()],
      ...names(shown),
    };
  });
}
