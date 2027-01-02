import { setImmediate as othersRun } from 'node:timers/promises';
import { type Caller, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { heldFieldDecrypter } from '../crypto/fields.ts';
import type { Ctx } from '../types.ts';
import { changedFiles } from './found-files.ts';
import { ownSession, relationOf, TASK_COLUMN } from './sessions.ts';
import { requireMessages } from './settings.ts';
import type { AgentLine } from './types.ts';

/** The most agents one find answers. */
const MOST = 10;

/** How many agents are looked at before other requests get their turn: a few milliseconds. */
const PART = 100;

/**
 * Up to this many waiting sessions firstThere asks each for a working sub-agent; with more it goes from the
 * sub-agents. It changes how they are read, never who is found.
 */
const WAIT = 200;

/**
 * The 11 minutes this transaction began in, as agent_sessions.seen_slot counts them (424-agent-find.sql). A
 * session there now was seen in this slot or the one before, or after the transaction began.
 */
const SLOT_NOW = sql`floor(extract(epoch from now()) / 660)::integer`;

/**
 * A session `s` there now, in the run `r`. The first line is the condition of agent_sessions_live_idx.
 * Shorter than `ended` for a client with no hooks: who is there now, not who may still get an answer.
 */
export const isThere = sql`r.id = r.root_id and r.state <> 'ended'
  and r.seen_at >= now() - interval '11 minutes' and s.state <> 'ended'`;

/**
 * The sessions there now: those seen, through agent_sessions_live_idx, and those of fixed addresses, which
 * are there between calls. There are few of the latter, read by id.
 */
const thereNow = (workspaceId: string): SQL => sql`
  select r.id from agent_sessions r
   where r.workspace_id = ${workspaceId} and r.id = r.root_id and r.state <> 'ended'
     and r.seen_at >= now() - interval '11 minutes'
  union
  select a.session_id from agent_addresses a
   where a.workspace_id = ${workspaceId} and a.session_id is not null`;

/**
 * The sessions that can hold the first MOST agents of findSessions while no word leaves one out. Every
 * session asks this at its start, so it reads only what can matter.
 *
 * findSessions' order goes by whose an agent is and where it works, newest first, so the first MOST are
 * among: the run of `from`, the newest MOST of its person, its person in its repository, that repository and
 * all, and the fixed addresses. The run is read from its own few rows, not by a join that would read
 * everyone.
 *
 * Each query uses an index of 424-agent-find.sql, so its conditions stand word for word, the state as a
 * literal. The slot (seen_slot) comes before the order: a gone session is never ended or deleted, and by
 * start time alone each one would be walked over.
 *
 * - Private and folder-key sessions show only to their person's agents, so they come from the person's index.
 *
 * - A caller that may find only its own reads only its person's.
 *
 * - `atWork`: a waiting session can have a working sub-agent. While no more than `wait` sessions wait, each
 * is asked for one; beyond that they are read from the working sub-agents (agent_sessions_below_idx), since
 * gone sub-agents stay marked as working.
 *
 * `wait`: WAIT, or what a test says.
 */
const firstThere = (
  workspaceId: string,
  from: { id: string; parentId: string | null } | undefined,
  folderKey: boolean,
  atWork: boolean,
  wait = WAIT,
): SQL => {
  const run = sql.join(
    [from?.id, from?.parentId].flatMap((id) => (id ? [sql`${id}::uuid`] : [])),
    sql`, `,
  );
  const seen = sql`r.seen_at >= now() - interval '11 minutes'`;
  const others = from
    ? sql`and r.id not in (${run}) and (r.parent_id is null or r.parent_id not in (${run}))`
    : sql``;
  // `me`: one row, also without `from`. Read once: each of the parts below asks it.
  const own = (session: SQL): SQL => sql`(not (${folderKey} or (select kept from me))
    or agent_own((select person from me), (select app_principal_id()),
                 ${session}.person_id, agent_session_reader(${session}.id)))`;
  const its = sql`and r.person_id = (select person from me)`;
  const person = sql`${its} and ${own(sql`r`)}`;
  const open = sql`and not r.private and not r.limited and not (select kept from me)`;
  const repo = sql`and r.repo = (select repo from me)`;
  // The sessions of one state that were seen in a slot: this one, or the one before (`back`).
  const inSlot = (state: 'working' | 'idle', back: 0 | 1): SQL => sql`
    r.workspace_id = ${workspaceId} and r.id = r.root_id and r.state = ${sql.raw(`'${state}'`)}
    and r.seen_slot = ${SLOT_NOW} - ${sql.raw(String(back))} and ${seen}`;
  const newest = (state: 'working' | 'idle', where: SQL, back: 0 | 1): SQL => sql`(
    select r.id from agent_sessions r
     where ${inSlot(state, back)} ${where} ${others}
     order by r.started_at desc, r.id limit ${MOST})`;
  const parts: SQL[] = [];
  for (const state of atWork ? (['working'] as const) : (['working', 'idle'] as const)) {
    for (const whose of folderKey ? [person] : [open, person]) {
      for (const back of [0, 1] as const) {
        parts.push(newest(state, whose, back));
        if (from) parts.push(newest(state, sql`${whose} ${repo}`, back));
      }
    }
  }
  // Seen in a later slot than this transaction began in: by a session that said so in the moment
  // between its start and this statement's. All of them, by agent_sessions_live_idx.
  const later = sql`r.workspace_id = ${workspaceId} and r.id = r.root_id and r.state <> 'ended'
    and r.seen_at >= to_timestamp(660 * (${SLOT_NOW} + 1))`;
  parts.push(sql`select r.id from agent_sessions r where ${later}`);
  // The sessions that wait while a sub-agent of theirs works. `from` and its orchestrator are not
  // asked for, so a session with no other at work is not one of the MOST.
  const notMe = from ? sql`and w.id not in (${run})` : sql``;
  const works = (where: SQL): SQL => sql`
    select w.root_id from agent_sessions w
     where w.workspace_id = ${workspaceId} and w.state = 'working' and w.id <> w.root_id ${where}
       ${notMe}`;
  const mine = sql`and w.person_id = (select person from me)`;
  const all = sql`and not (select kept from me)`;
  // The waiting sessions that are there: everybody's and the person's, one counted once (`union`). At most
  // `wait`+1 per part, each in index order, with the limit as a subquery so the planner cannot read the
  // number and gather everything first. `own` is asked below, only for those with a sub-agent at work.
  const waiting = (where: SQL, order: SQL): SQL => sql`(
    select r.id, r.started_at, r.repo, r.person_id from agent_sessions r
     where ${where} ${others}
     ${order} limit (select ${wait + 1}::bigint))`;
  const there = [
    ...(folderKey ? [its] : [open, its]).flatMap((kind) =>
      ([0, 1] as const).map((back) =>
        waiting(sql`${inSlot('idle', back)} ${kind}`, sql`order by r.started_at desc, r.id`),
      ),
    ),
    waiting(sql`${later} and r.state = 'idle'`, sql``),
  ];
  const isFew = sql`(select few from asked)`;
  // Few wait: each is asked for a working sub-agent. Else from sub-agent to session by id (`offset 0` keeps
  // that order).
  const below = sql`waiting as materialized (
      select * from (${sql.join(there, sql` union `)}) r limit ${wait + 1}),
    asked as materialized (select count(*) <= ${wait} as few from waiting),
    below as materialized (
    select r.id, r.started_at, r.repo, r.person_id
      from (select r.id, r.started_at, r.repo, r.person_id from waiting r
             where ${isFew}
               and exists (${works(sql`and w.person_id = r.person_id and w.root_id = r.id
                                       and (w.person_id = (select person from me)
                                            ${folderKey ? sql`` : sql`or not (select kept from me)`})`)})
            offset 0) r
     where ${own(sql`r`)}
    union all
    select r.id, r.started_at, r.repo, r.person_id
      from (select distinct u.root_id
              from (${works(sql`${mine} and not ${isFew}`)}
                    ${folderKey ? sql`` : sql`union all ${works(sql`${all} and not ${isFew}`)}`}) u) w
     cross join lateral (
       select r.id, r.started_at, r.repo, r.person_id from agent_sessions r
        where r.id = w.root_id and r.workspace_id = ${workspaceId} and r.id = r.root_id
          and r.state = 'idle' and ${seen} and ${own(sql`r`)} ${others}
       offset 0) r)`;
  const waits = (where: SQL): SQL => sql`(
    select b.id from below b ${where} order by b.started_at desc, b.id limit ${MOST})`;
  if (atWork) {
    const its = sql`b.person_id = (select person from me)`;
    const here = sql`b.repo = (select repo from me)`;
    parts.push(waits(sql``), waits(sql`where ${its}`));
    if (from) parts.push(waits(sql`where ${here}`), waits(sql`where ${its} and ${here}`));
  }
  if (from) {
    parts.push(sql`
      select (select r.id from agent_sessions r
               where r.id = o.root_id and r.workspace_id = ${workspaceId} and r.id = r.root_id
                 and r.state <> 'ended' and ${seen})
        from agent_sessions o where o.id in (${run}) or o.parent_id in (${run})`);
  }
  parts.push(sql`
    select a.session_id from agent_addresses a
     where a.workspace_id = ${workspaceId} and a.session_id is not null`);
  return sql`
    with me as materialized (
      select (select message_person()) as person, m.repo,
             coalesce(m.private or m.limited, false) as kept
        from (select 1) one
        left join agent_sessions m on m.id = ${from?.id ?? null}::uuid)
      ${atWork ? sql`, ${below}` : sql``}
    ${sql.join(parts, sql` union `)}`;
};

/**
 * The pools of a fixed address's session with its line in each, as a column of find's one statement. A pool
 * is read through its members, and the row policies show a pool only where they show a member.
 */
const IN_POOLS = sql`
  (select json_agg(json_build_object(
            'pool', pa.address, 'createdAt', p.created_at, 'addedAt', m.created_at,
            'open', l.open, 'waiting', l.waiting,
            'takes', agent_pool_skip(m.pool_id, m.member_id) is null))
     from agent_addresses a
     join agent_pool_members m on m.member_id = a.id
     join agent_pools p on p.id = m.pool_id
     join agent_addresses pa on pa.id = p.id
     cross join lateral agent_pool_line(m.member_id) l
    where r.fixed and a.session_id = s.id)`;

type InPool = {
  pool: string;
  createdAt: string;
  addedAt: string;
  open: number;
  waiting: number;
  takes: boolean;
};

/**
 * The pools as lines, built from the members that fit every word: by the pool's address, a member's, or the
 * person's name.
 */
function poolLines(rows: Found[], words: string[]): AgentLine[] {
  type Line = AgentLine & { members: (NonNullable<AgentLine['pool']>[number] & { at: string })[] };
  const lines = new Map<string, Line>();
  for (const { address, mine, name, pools } of rows) {
    for (const { pool, createdAt, addedAt, ...line } of pools ?? []) {
      const found = lines.get(pool) ?? {
        address: pool,
        // The members of a pool are one person's, or the workspace's agents: the first says whose.
        relation: mine ? ('yours' as const) : ('teammate' as const),
        who: mine ? null : name,
        harness: 'other' as const,
        repo: null,
        branch: null,
        task: null,
        state: 'idle' as const,
        orchestrator: null,
        seenAt: new Date(createdAt).toISOString(),
        members: [],
      };
      lines.set(pool, found);
      found.members.push({ address, ...line, at: addedAt });
    }
  }
  return [...lines.values()]
    .sort((a, b) => a.address.localeCompare(b.address))
    .flatMap(({ members, ...line }) => {
      // In the order they were added, as the pool's own routes list them.
      const pool = members
        .sort((a, b) => a.at.localeCompare(b.at) || a.address.localeCompare(b.address))
        .map(({ at: _, ...member }) => member);
      const all = [line.address, line.who, ...pool.map((member) => member.address)]
        .join('\n')
        .toLowerCase();
      return words.every((word) => all.includes(word)) ? [{ ...line, pool }] : [];
    });
}

type Found = Omit<
  AgentLine,
  'relation' | 'who' | 'task' | 'seenAt' | 'calledAt' | 'nearest' | 'pool'
> & {
  id: string;
  parentId: string | null;
  personId: string;
  mine: boolean;
  name: string | null;
  taskEnc: Buffer | null;
  seenAt: string | Date;
  calledAt: string | Date | null;
  /** Only for the session of a fixed address that is a member of pools. */
  pools: InPool[] | null;
};

/**
 * GET agent-sessions: the agents there now that fit every word, at most 10: the orchestrator of `from`, the
 * rest of its run, its repository, the others. The row policy hides others' private sessions. Reads only, no
 * event.
 *
 * An agent with a fixed address is there whether it calls or not: `fixed` says so, state `idle` unless it
 * called in the last 11 minutes, `calledAt` null before the first call. A message to it waits until it takes
 * it.
 *
 * A pool comes first as a line with `pool`: the members this find read, with their open and waiting
 * questions. A pool with no visible member is not there. With no word only the first 10 agents are read, and
 * pools show by those.
 *
 * For the tool `message` alone:
 *
 * - `atWork`: only who works now, without the orchestrator of `from`. Order: the run of `from`, then its
 * person's other agents, then the others, repository first within each, so a teammate's new sessions do not
 * crowd out the caller's own. No pools: working members are listed by address.
 *
 * - `nearest`: when nobody fits every word, who fits the most, marked `nearest`, as agents write everything
 * into `find`. Words under three letters and the harness name fit by chance and do not count here.
 */
export async function findSessions(
  ctx: Ctx,
  caller: Caller,
  input: {
    from?: string | undefined;
    find: string;
    atWork?: boolean;
    nearest?: boolean;
    /** For a test: up to how many sessions that wait are each asked for a sub-agent (firstThere). */
    wait?: number;
  },
): Promise<AgentLine[]> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const { workspaceId } = caller;
  const words = input.find.toLowerCase().split(/\s+/).filter(Boolean);
  // A file stays the word it is, its colon and its case too: `acme-app:src/Tax.ts` (found-files.ts).
  const asked = input.nearest
    ? [...new Set(input.find.split(/(?:[\s,;"'()]|:(?=[\s,;:"'()]|$))+/).filter(Boolean))]
    : [];
  const { from, rows, key, changed } = await withPrincipal(ctx.db, caller, async (tx) => {
    const from = input.from ? await ownSession(tx, caller, input.from) : undefined;
    // An agent that may write to nobody else's finds nobody else's (agent_own in 420-agent-messages.sql: no
    // team agent working for the person). A task may hold what an access rule hides and nobody checks it:
    // with a rule on only one's own person's are shown, and to a team agent its own. Branch and repository
    // are free text of up to 300 characters, so the same applies; the caller's own repository stays, as find
    // is asked for it most.
    const open = sql`(not (select access_rules_active())
                      or (s.person_id = (select message_person())
                          and ((select message_own())
                               or s.principal_id = (select app_principal_id()))))`;
    // Whom an agent that may write to nobody else's finds: see above.
    const mayFind = (session: SQL): SQL => sql`(not (${caller.pathPrefix !== null}
                or coalesce((select me.private or me.limited from agent_sessions me
                              where me.id = ${from?.id ?? null}::uuid), false))
              or agent_own((select message_person()), (select app_principal_id()),
                           ${session}.person_id, agent_session_reader(${session}.id)))`;
    const candidates =
      words.length === 0
        ? firstThere(
            workspaceId,
            from,
            caller.pathPrefix !== null,
            input.atWork === true,
            input.wait,
          )
        : thereNow(workspaceId);
    const ownRun = sql`s.person_id = me.person_id
                       and (s.id = me.parent_id or s.parent_id in (me.id, me.parent_id))`;
    const mine = sql`s.person_id = (select message_person())`;
    const place = input.atWork
      ? sql`case when ${ownRun} then 0
                 when ${mine} and s.repo = me.repo then 1 when ${mine} then 2
                 when s.repo = me.repo then 3 else 4 end`
      : sql`case when ${ownRun} then 0 when s.repo = me.repo then 1 else 2 end`;
    const rows = await tx.execute<Found>(sql`
      select s.id, s.address, s.parent_id as "parentId", s.person_id as "personId", s.harness,
             case when ${open} or s.repo = me.repo then s.repo end as repo,
             case when ${open} then s.branch end as branch,
             case when r.fixed and r.seen_at < now() - interval '11 minutes' then 'idle'
                  else s.state end as state,
             greatest(s.seen_at, r.seen_at) as "seenAt", r.fixed,
             case when r.fixed and r.seen_at > r.started_at then r.seen_at end as "calledAt",
             s.person_id = (select message_person()) as mine, p.display_name as name,
             o.address as orchestrator,
             case when ${open} then s.task_enc end as "taskEnc",
             ${input.atWork ? sql`null::json` : IN_POOLS} as pools
        from agent_sessions r
        join agent_sessions s on s.root_id = r.id
        left join principals p on p.id = s.person_id
        left join agent_sessions o on o.id = s.parent_id
        left join agent_sessions me on me.id = ${from?.id ?? null}::uuid
       where r.id in (${candidates})
         and r.workspace_id = ${workspaceId} and r.state <> 'ended' and s.state <> 'ended'
         and s.id is distinct from me.id
         ${
           input.atWork
             ? sql`and s.state = 'working' and r.seen_at >= now() - interval '11 minutes'
                   and (s.id is distinct from me.parent_id or s.person_id is distinct from me.person_id)`
             : sql``
         }
         and ${mayFind(sql`s`)}
       order by ${place},
                s.id is not distinct from me.parent_id desc,
                r.started_at desc, r.id, s.id = r.id desc, s.started_at, s.id
       ${words.length === 0 ? sql`limit ${MOST}` : sql``}`);
    // Which of them changed a file that a word names (DEV-35730), where `open` lets the asker know.
    const changed = await changedFiles(
      tx,
      ctx,
      workspaceId,
      rows.length > 0 ? [input.find, ...asked].join(' ') : '',
      open,
    );
    const key = rows.length > 0 ? await heldFieldDecrypter(tx, ctx, workspaceId) : undefined;
    return { from, rows, key, changed };
  });
  const found: AgentLine[] = poolLines(rows, words).slice(0, MOST);
  if (!key || found.length === MOST) return found;
  // Task lines are encrypted, so the words are compared here, one agent after the other. Outside the
  // transaction and in parts: thousands of them would hold a connection and every other request.
  let near: AgentLine[] = [];
  let most = 1;
  try {
    for (const [i, row] of rows.entries()) {
      if (i > 0 && i % PART === 0) await othersRun();
      const { address, harness, repo, branch, state, orchestrator, mine, name, fixed } = row;
      const task = row.taskEnc && key.decrypt(TASK_COLUMN, row.id, row.taskEnc);
      // No word holds a line end, so none fits over two fields.
      const own = [address, repo, branch, task, name].join('\n').toLowerCase();
      const all = `${own}\n${harness}`;
      const fits = (word: string) => all.includes(word) || changed.fits(word, row.id, all);
      const isFound = words.every(fits);
      const isNear = (word: string) =>
        [...word].length >= 3 && (own.includes(word) || changed.fits(word, row.id, own));
      const count =
        isFound || asked.length < 2 ? 0 : asked.filter((word) => isNear(word.toLowerCase())).length;
      if (!isFound && count < most) continue;
      const files = changed.of(row.id);
      const line: AgentLine = {
        address,
        relation: from ? relationOf(from, row) : mine ? 'yours' : 'teammate',
        who: mine ? null : name,
        harness,
        repo,
        branch,
        task,
        ...(files.length > 0 ? { files } : {}),
        state,
        orchestrator,
        seenAt: new Date(row.seenAt).toISOString(),
        // Only for a fixed address: every other answer stays as it was.
        ...(fixed ? { fixed, calledAt: row.calledAt && new Date(row.calledAt).toISOString() } : {}),
        ...(isFound ? {} : { nearest: true }),
      };
      if (isFound) {
        found.push(line);
        if (found.length === MOST) break;
      } else {
        if (count > most) [near, most] = [[], count];
        if (near.length < MOST) near.push(line);
      }
    }
  } finally {
    key.end();
  }
  return found.length > 0 ? found : near;
}
