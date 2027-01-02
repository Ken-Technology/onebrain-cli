import { setTimeout as pause } from 'node:timers/promises';
import { type JobSender, log, messageCheckOlderKey, QUEUES, sendJob } from '@onebrain/core';
import { type Db, literal, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { versionsOf } from '../access-rules/check.ts';
import { TEXTS_PER_CALL, talksToModel } from '../access-rules/judge.ts';
import { keysOf, NOBODY } from '../access-rules/keys.ts';
import { holdRules } from '../access-rules/lock.ts';
import type { RuleForModel, RuleVerdict } from '../access-rules/types.ts';
import { uuids } from '../loop/uuids.ts';
import type { LoopDeps, WorkerDeps } from '../types.ts';
import {
  type Item,
  isClear,
  judge,
  keyRevoked,
  lockUnjudged,
  MESSAGE_CHECK_MS,
  toJudge,
} from './allowed.ts';
import { settleBoardNames } from './summaries.ts';

// Messages from before an access rule are judged by it. Once a rule is on, nobody outside their talk reads
// them (agent_messages_app, 421-agent-talks.sql). This job asks about them, newest first, and opens each to
// everybody no rule keeps out. The rule's apply job sends it and the minute's job finds what is left
// (433-agent-older-messages.sql), so it resumes after a deploy, a crash, the cap or a model outage.

/** How many calls about 20 messages each go out at once. */
export const OLDER_CALLS = 8;
/** How long one job works. The rest is a new job's, so another workspace waits no longer for its turn. */
const WORK_MS = 10 * 60_000;
/** How many ids one statement finds: a few minutes of calls. */
const PAGE = 2_000;
/** How long a verdict tries to be written while somebody holds its message: a receipt holds one for milliseconds. */
const WRITE_MS = 10_000;
const LOOK_AGAIN_MS = 250;
/** How often the claim is used. A connection with an open transaction that says nothing is closed after 5 minutes. */
const BEAT_MS = 30_000;

/**
 * `done`: every older message is judged and the job names are shown again. `more`: time ran out or the job
 * was told to stop. `waiting`: nobody can say now, or a rule is still being applied. `taken`: another job has
 * this workspace.
 */
export type OlderOutcome = 'done' | 'more' | 'waiting' | 'taken';

/** What the rules of the workspace say of its older messages (agent_rule_times). Times as Postgres writes them. */
type Times = {
  since: string | null;
  newest: string | null;
  earlier: string | null;
  gone: string | null;
};
/** Up to 20 messages for one call. `newest`: they were judged since every other rule, so the newest alone is asked. */
type Group = { ids: string[]; newest: boolean; times: Times };

const at = (time: string | null): SQL => sql`(select ${time}::timestamptz)`;
/** Whether message `m` waits for the rules of now. */
const isOlder = ({ since, gone }: Times): SQL =>
  sql`agent_message_older(m, ${since}::timestamptz, ${gone}::timestamptz)`;
const sameTimes = (one: Times, other: Times): boolean =>
  one.since === other.since &&
  one.newest === other.newest &&
  one.earlier === other.earlier &&
  one.gone === other.gone;

/** Queues the job for a workspace. One waits at most (the queue is short), and a lost one is sent again by the minute's job. */
export async function queueOlderCheck(
  ctx: { queue: JobSender },
  workspaceId: string,
): Promise<void> {
  const job = { workspaceId };
  try {
    await sendJob(ctx.queue, QUEUES.messageCheckOlder, job, {
      singletonKey: messageCheckOlderKey(job),
    });
  } catch (error) {
    log.warn('Could not queue the check of older messages', {
      workspaceId,
      name: (error as Error).name,
    });
  }
}

/** Every minute: queues the job of each workspace that has something left to judge or to show again. */
export async function queueOlderChecks(deps: { db: Db; queue: JobSender }): Promise<number> {
  // Ids only, across workspaces: a definer granted to the worker.
  const rows = await deps.db.execute<{ id: string }>(sql`select message_checks_older() as id`);
  for (const { id } of rows) await queueOlderCheck(deps, id);
  return rows.length;
}

/**
 * Judges one workspace's older messages, OLDER_CALLS calls at once, and answers how many. Each is asked as a
 * new one is (toJudge in allowed.ts), with every active rule, or the newest alone where it was judged since
 * all the others, whose key then joins those it has. One job per workspace at a time, so no message is paid
 * for twice. What was asked is written even when the job is told to stop. New messages and memory checks go
 * first (giveWay). `loop` null: nothing is asked.
 */
export async function judgeOlderMessages(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  workspaceId: string,
  options: { signal?: AbortSignal; workMs?: number } = {},
): Promise<{ judged: number; outcome: OlderOutcome }> {
  const until = Date.now() + (options.workMs ?? WORK_MS);
  const run = await alone(deps.db, workspaceId, (lost) => {
    const stopped = () => options.signal?.aborted === true || lost.aborted;
    return judgeAll(deps, loop, workspaceId, stopped, until);
  });
  return run ?? { judged: 0, outcome: 'taken' };
}

/**
 * Runs `work` unless another job has this workspace: null then. The claim is an advisory lock of an otherwise
 * empty transaction, so it ends with the worker. `lost` aborts when its connection is gone, as another job
 * may begin then.
 */
async function alone<T>(
  db: Db,
  workspaceId: string,
  work: (lost: AbortSignal) => Promise<T>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [claim] = await tx.execute<{ mine: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`older-messages:${workspaceId}`}, 0)) as mine`,
    );
    if (!claim?.mine) return null;
    const lost = new AbortController();
    const beat = setInterval(() => {
      tx.execute(sql`select 1`).catch(() => lost.abort());
    }, BEAT_MS);
    try {
      return await work(lost.signal);
    } finally {
      clearInterval(beat);
    }
  });
}

/** The rules as they are for the older messages. Null when none may be judged now. */
async function readTimes(tx: Tx): Promise<Times | null> {
  const [row] = await tx.execute<Times & { applying: boolean; on: boolean }>(sql`
    select t.since::text as since, t.newest, t.earlier::text as earlier, t.gone::text as gone, t.applying,
           exists (select 1 from workspaces w where w.id = app_workspace_id() and w.agent_messages) as on
      from agent_rule_times(app_workspace_id()) t`);
  // Messages are off, or a rule that is on is still being applied: old memories go first, and that rule's job
  // sends this one when they are done.
  if (!row?.on || row.applying) return null;
  const { since, newest, earlier, gone } = row;
  return { since, newest, earlier, gone };
}

/**
 * Whether the rules are still the ones `times` were read from. Call under holdRules, so they hold until the
 * transaction ends.
 */
const sameRules = async (tx: Tx, times: Times): Promise<boolean> => {
  const now = await readTimes(tx);
  return now !== null && sameTimes(now, times);
};

/** The work of judgeOlderMessages, for whoever has the claim. */
async function judgeAll(
  deps: WorkerDeps,
  loop: LoopDeps | null,
  workspaceId: string,
  stopped: () => boolean,
  until: number,
): Promise<{ judged: number; outcome: OlderOutcome }> {
  const inWorkspace = <T>(run: (tx: Tx) => Promise<T>) =>
    withWorkspaceWorker(deps.db, workspaceId, run);
  /** The groups nobody asks about yet, newest first. */
  let todo: Group[] = [];
  /** The ids in `todo` and in the calls, and those this job could not settle: a page leaves them out. */
  const taken = new Set<string>();
  const release = (ids: string[]) => {
    for (const id of ids) taken.delete(id);
  };
  let judged = 0;
  let empty = false; // the last page was
  let left = false; // something could not be settled: the next job asks again
  let ended = false; // nobody can say now, or a call failed: every caller stops
  const inTime = () => !stopped() && Date.now() < until;
  const goesOn = () => !ended && inTime();

  /** The newest that are left, in groups for one call each. Those for which one rule is asked go apart. */
  const readPage = async () => {
    const page = await inWorkspace(async (tx) => {
      const times = await readTimes(tx);
      return times && { times, rows: await olderPage(tx, times, [...taken]) };
    });
    if (!page) {
      ended = true;
      return;
    }
    empty = page.rows.length === 0;
    const open = new Map<boolean, Group>();
    for (const { id, newest } of page.rows) {
      let group = open.get(newest);
      if (!group || group.ids.length === TEXTS_PER_CALL) {
        group = { ids: [], newest, times: page.times };
        open.set(newest, group);
        todo.push(group);
      }
      group.ids.push(id);
      taken.add(id);
    }
  };
  let reading: Promise<void> | null = null;
  /** The next group, null when there is none. The callers read a page together. */
  const next = async (): Promise<Group | null> => {
    while (goesOn()) {
      const group = todo.shift();
      if (group) return group;
      if (empty) return null;
      reading ??= readPage().finally(() => {
        reading = null;
      });
      await reading;
    }
    return null;
  };
  /** The rules are not the ones the groups were made for: these messages and all that wait are found anew. */
  const startOver = (ids: string[]) => {
    release(ids);
    for (const group of todo) release(group.ids);
    todo = [];
    empty = false;
  };

  const othersWait = async (): Promise<boolean> => {
    const [row] = await inWorkspace((tx) =>
      tx.execute<{ wait: boolean }>(sql`
        select exists (select 1 from agent_messages m
                        where m.workspace_id = app_workspace_id() and m.state = 'checking')
            or exists (select 1 from pgboss.job j
                        where j.name = ${QUEUES.accessCheck} and j.state in ('created', 'retry')
                          and j.start_after <= now()
                          and j.data->>'workspaceId' = app_workspace_id()::text) as wait`),
    );
    return row?.wait === true;
  };
  /**
   * Waits while a new message or a memory check waits for its turn, but no longer than a new message waits at
   * most, so older ones get theirs in a busy workspace.
   */
  const giveWay = async () => {
    const enough = Date.now() + MESSAGE_CHECK_MS;
    while (goesOn() && Date.now() < enough && (await othersWait())) await pause(LOOK_AGAIN_MS);
  };

  /**
   * Texts that do not open are judged for good: each stays with the person it came from and gets a check
   * time, or it would be found again for ever.
   */
  const closeUnreadable = async (ids: string[], times: Times): Promise<'changed' | undefined> => {
    if (ids.length === 0) return;
    return inWorkspace(async (tx) => {
      await holdRules(tx, workspaceId);
      // By the rules of now, as a verdict (write): with the last one gone meanwhile nothing is closed.
      if (!(await sameRules(tx, times))) return 'changed';
      const held = await lockUnjudged(tx, ids, isOlder(times));
      if (held.length < ids.length) left = true;
      await tx.execute(sql`
        update agent_messages m
           set access_keys = array(
                 select distinct k from unnest(m.access_keys || coalesce(
                   case when m.kind = 'notice' then agent_session_reader(m.to_id) else m.from_person_id end,
                   ${NOBODY}::uuid)) k),
               access_checked_at = now(), access_unsure_at = null
         where m.workspace_id = app_workspace_id() and m.id = any (${uuids(held)})`);
      return undefined;
    });
  };

  /**
   * Writes the verdicts by the rules they were asked for: `changed` when those are no longer current. Locks
   * in everybody's order (lockUnjudged). A held message is not waited for, and its verdict is written a
   * moment later. One nobody could tell about keeps the access it has.
   *
   * The rules are compared twice under their lock: their times, which decided which messages wait and whether
   * the newest rule alone was asked, and their versions, read with the texts. Either alone lets through a
   * verdict a rule was never asked for, as a rule switched on between the reads is among the versions and not
   * in the times.
   *
   * One its sender holds (agent_message_held) that is doubted again gets the check time and no
   * access_unsure_at: with it, it was found only while a rule is on and stayed hidden after every rule was
   * gone.
   */
  const write = async (
    items: Item[],
    verdicts: RuleVerdict[],
    { rules, newest, times }: { rules: RuleForModel[]; newest: boolean; times: Times },
  ): Promise<'changed' | undefined> => {
    let decided = items.flatMap(({ id, personId, joined }, i) => {
      const verdict = verdicts[i] as RuleVerdict;
      // As in judgeNext: it was read with what waited beside it, and is asked about alone once that is settled.
      // It stays in `taken`, so this job does not ask again.
      if (joined && !isClear(verdict)) {
        left = true;
        return [];
      }
      return [{ id, keys: keysOf(verdict, personId), unsure: verdict.unsure }];
    });
    const enough = Date.now() + WRITE_MS;
    while (decided.length > 0) {
      const wrote = await inWorkspace(async (tx) => {
        await holdRules(tx, workspaceId);
        if (!(await sameRules(tx, times))) return null;
        const ids = decided.map(({ id }) => id);
        const held = new Set(await lockUnjudged(tx, ids, isOlder(times)));
        const now = await tx.execute<{ id: string; version: number }>(sql`
          select id, version from access_rules
           where workspace_id = app_workspace_id() and state = 'active' order by created_at, id`);
        if (versionsOf([...now]) !== versionsOf(rules)) return null;
        const mine = decided.filter(({ id }) => held.has(id));
        const keys = newest ? sql`m.access_keys || d.keys` : sql`d.keys`;
        await tx.execute(sql`
          update agent_messages m
             set access_keys = case when d.unsure then m.access_keys
                                    else nullif(array(select distinct k from unnest(${keys}) k), '{}') end,
                 access_checked_at = case when d.unsure and not agent_message_held(m) then m.access_checked_at
                                          else now() end,
                 access_unsure_at = case when d.unsure and not agent_message_held(m) then now() end
            from jsonb_to_recordset(${literal(JSON.stringify(mine))}::jsonb) as d(id uuid, keys uuid[], unsure boolean)
           where m.workspace_id = app_workspace_id() and m.id = d.id`);
        // Of the others those that somebody holds. One whose text went meanwhile is no longer there.
        const others = ids.filter((id) => !held.has(id));
        const still = others.length
          ? await tx.execute<{ id: string }>(sql`
              select m.id from agent_messages m
               where m.workspace_id = app_workspace_id() and m.id = any (${uuids(others)}) and ${isOlder(times)}`)
          : [];
        return { mine: mine.length, still: new Set(still.map(({ id }) => id)) };
      });
      if (!wrote) return 'changed';
      judged += wrote.mine;
      release(decided.filter(({ id }) => !wrote.still.has(id)).map(({ id }) => id));
      decided = decided.filter(({ id }) => wrote.still.has(id));
      if (decided.length === 0) return;
      if (Date.now() >= enough) {
        left = true;
        return;
      }
      await pause(LOOK_AGAIN_MS);
    }
  };

  /** One group: read, asked about and written. What does not fit into the call goes back to the front. */
  const judgeGroup = async ({ ids, newest, times }: Group) => {
    const read = await inWorkspace(async (tx) => {
      const now = await readTimes(tx);
      if (!now) return null;
      if (!sameTimes(now, times)) return 'changed';
      const fits = sql`m.id = any (${uuids(ids)})`;
      const order = sql`m.created_at desc, m.id desc`;
      return toJudge(tx, deps, workspaceId, fits, order, undefined, isOlder(times));
    });
    if (!read) {
      ended = true;
      return;
    }
    if (read === 'changed') return startOver(ids);
    const { items, unreadable, rules, seen } = read;
    const rest = seen === undefined ? [] : ids.slice(ids.indexOf(seen) + 1);
    if (rest.length > 0) todo.unshift({ ids: rest, newest, times });
    if ((await closeUnreadable(unreadable, times)) === 'changed') return startOver(ids);

    const asked = newest ? rules.filter(({ id }) => id === times.newest) : rules;
    // A text that talks to an AI is asked about in a call of its own (judge.ts), once the others are written.
    const alone = items.filter((item) => talksToModel(item.judged, item.beside ?? item.before));
    const together = items.filter((item) => !alone.includes(item));
    for (const part of [together, ...alone.map((item) => [item])]) {
      if (part.length === 0) continue;
      if (rules.length > 0) await giveWay();
      if (!goesOn()) return;
      const verdicts = await judge(loop, workspaceId, asked, part);
      if (!verdicts) {
        ended = true;
        return;
      }
      if ((await write(part, verdicts, { rules, newest, times })) === 'changed') {
        return startOver(items.map(({ id }) => id));
      }
    }
  };
  const caller = async () => {
    try {
      for (let group = await next(); group; group = await next()) await judgeGroup(group);
    } catch (error) {
      ended = true;
      throw error;
    }
  };

  /**
   * Shows what was written about jobs from before the rule again once their messages are judged
   * (settleBoardNames). True when no job waits for that.
   */
  const showNames = async (): Promise<boolean> => {
    for (;;) {
      const { closed, opened, waiting } = await settleBoardNames(deps, workspaceId);
      if (waiting === 0) return true;
      if (closed + opened === 0 || stopped()) return false;
    }
  };

  /**
   * A removed rule hides nothing, but the job numbers were counted without what it hid: recount them, a few
   * at a time, as it holds up this workspace's sends.
   */
  const countAgain = async (): Promise<boolean> => {
    while (!stopped()) {
      const counted = await inWorkspace(async (tx) => {
        await holdRules(tx, workspaceId);
        const [row] = await tx.execute<{ n: number }>(sql`select recount_agent_jobs(20) as n`);
        return row?.n ?? 0;
      });
      if (counted === 0) return true;
    }
    return false;
  };

  try {
    // Each ends what it asked about, also when another one failed: a call that is out is paid for.
    const callers = await Promise.allSettled(Array.from({ length: OLDER_CALLS }, caller));
    const named = !stopped() && (judged > 0 || !ended) && (await showNames());
    const shown = (await countAgain()) && named;
    for (const one of callers) if (one.status === 'rejected') throw one.reason;
    if (ended) return { judged, outcome: 'waiting' };
    if (!inTime()) return { judged, outcome: 'more' };
    return { judged, outcome: shown && !left ? 'done' : 'waiting' };
  } catch (error) {
    // The workspace is on its way out: nothing of it opens, and nobody is told.
    if (keyRevoked(error)) return { judged, outcome: 'waiting' };
    throw error;
  }
}

/**
 * The newest messages that wait for the current rules, except `taken`. Each part is read by its own index
 * (433-agent-older-messages.sql says why).
 */
export async function olderPage(
  tx: Tx,
  times: Times,
  taken: string[],
  limit = PAGE,
): Promise<{ id: string; newest: boolean }[]> {
  const [since, gone] = [at(times.since), at(times.gone)];
  const part = (where: SQL, order: SQL) => sql`
    select m.id, m.created_at from agent_messages m
     where m.workspace_id = app_workspace_id() and m.text_enc is not null
       and m.id <> all (${uuids(taken)}) and ${where}
     order by ${order}`;
  const isHeld = sql`(m.from_person_id = any (m.access_keys) or (m.kind = 'notice' and m.access_keys is not null))`;
  const parts = [
    ...(times.since
      ? [
          sql`${part(
            sql`m.access_unsure_at is null and m.access_keys is null and m.access_checked_at is null`,
            sql`m.created_at desc, m.id desc`,
          )} limit ${limit}`,
          part(
            sql`m.access_unsure_at is null and m.access_checked_at is not null and m.access_checked_at < ${since}`,
            sql`m.access_checked_at, m.created_at, m.id`,
          ),
          part(
            sql`m.access_unsure_at is not null and m.access_unsure_at < greatest(${since}, ${gone})`,
            sql`m.access_unsure_at, m.id`,
          ),
        ]
      : []),
    ...(times.gone
      ? [
          part(
            sql`m.access_unsure_at is null and m.access_checked_at is not null and m.access_checked_at < ${gone} and ${isHeld}
                and agent_message_held(m)
                ${times.since ? sql`and m.access_checked_at >= ${since}` : sql``}`,
            sql`m.access_checked_at, m.id`,
          ),
        ]
      : []),
  ];
  if (parts.length === 0) return [];
  // Judged since every rule but the newest, and none was removed that may have been the one in doubt.
  const newest = sql`coalesce(m.access_checked_at >= ${at(times.earlier)} and m.access_checked_at < ${since}, false)
    and not (coalesce(m.access_checked_at < ${gone}, false) and agent_message_held(m))`;
  return tx.execute<{ id: string; newest: boolean }>(sql`
    select m.id, ${newest} as newest
      from (select id, created_at from (${sql.join(
        parts.map((one) => sql`(${one})`),
        sql` union all `,
      )}) every_one
             order by created_at desc, id desc limit ${limit}) older
      join agent_messages m on m.workspace_id = app_workspace_id() and m.id = older.id and ${isOlder(times)}
     order by older.created_at desc, older.id desc`);
}
