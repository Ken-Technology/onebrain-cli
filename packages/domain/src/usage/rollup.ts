import { log } from '@onebrain/core';
import { type Db, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pgErrorCode } from '../errors.ts';
import type { UsageEvent, WorkerDeps } from '../types.ts';

/** Use events one pass folds from one workspace, in one transaction. */
const PASS_ROWS = 5_000;
/** Use events one run folds at most, across workspaces. What is left waits for the next run. */
const RUN_ROWS = 50_000;
/**
 * How many principals item_usage.principals keeps (reach counts on past them), and
 * item_usage.wrong_principals. Confidence stops at three readers who marked an item wrong.
 */
const PRINCIPALS_KEPT = 50;
/** Rolled events older than this many days are deleted, once a day (pruneUsage). */
const KEEP_DAYS = 90;
/**
 * Items one upsert statement names at most. A row binds 15 parameters and the driver refuses a
 * statement with 65,534 or more, so a pass of 5,000 distinct items goes in chunks.
 */
const UPSERT_ITEMS = 1_000;

type Counter = 'shown' | 'reads' | 'cited' | 'useful' | 'wrong' | 'not_relevant';
const COUNTERS: readonly Counter[] = ['shown', 'reads', 'cited', 'useful', 'wrong', 'not_relevant'];
/**
 * The item_usage counter each event adds to. An event with none (acted_ok, acted_failed, which a
 * worker of a release before 0.4.0 still writes) is marked rolled and counts nowhere.
 */
const COUNTER_OF: Partial<Record<UsageEvent, Counter>> = {
  shown: 'shown',
  read: 'reads',
  cited: 'cited',
  feedback_useful: 'useful',
  feedback_wrong: 'wrong',
  feedback_not_relevant: 'not_relevant',
};
/** A use: it moves last_used_at. A shown is not one. */
const USES: ReadonlySet<string> = new Set(['read', 'cited', 'feedback_useful']);
/**
 * Who read counts toward reach (D26). Not `cited`: the one-brain agent records every
 * citation, so it would add itself to the reach of each cited item; `cited` is its own counter.
 */
const REACHES: ReadonlySet<string> = new Set(['read']);
/** What an item_usage row already holds about who used the item. */
type Kept = { principals: string[]; reach: number; wrongPrincipals: string[] };
const NOTHING_KEPT: Kept = { principals: [], reach: 0, wrongPrincipals: [] };

type EventRow = {
  id: string;
  item_kind: string;
  item_id: string;
  principal_id: string;
  event: UsageEvent;
  at: string | Date;
};
type Folded = {
  kind: string;
  id: string;
  counts: Record<Counter, number>;
  principals: string[];
  wrongPrincipals: string[]; // who sent feedback_wrong, each once
  lastUsedAt: Date | null;
};

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

/** The batch's events added up per item, in TypeScript, so the upsert names each item once. */
function fold(events: (EventRow & { counter: Counter })[]): Map<string, Folded> {
  const items = new Map<string, Folded>();
  for (const row of events) {
    const key = `${row.item_kind}:${row.item_id}`;
    let item = items.get(key);
    if (!item) {
      const counts = Object.fromEntries(COUNTERS.map((c) => [c, 0])) as Record<Counter, number>;
      item = {
        kind: row.item_kind,
        id: row.item_id,
        counts,
        principals: [],
        wrongPrincipals: [],
        lastUsedAt: null,
      };
      items.set(key, item);
    }
    item.counts[row.counter] += 1;
    if (REACHES.has(row.event) && !item.principals.includes(row.principal_id)) {
      item.principals.push(row.principal_id);
    }
    if (row.event === 'feedback_wrong' && !item.wrongPrincipals.includes(row.principal_id)) {
      item.wrongPrincipals.push(row.principal_id);
    }
    if (USES.has(row.event)) {
      const at = new Date(row.at);
      if (!item.lastUsedAt || at > item.lastUsedAt) item.lastUsedAt = at;
    }
  }
  return items;
}

/**
 * The usage-rollup job (every 5 minutes, D21, D26): every workspace with an event nobody rolled
 * up yet, its events added into item_usage, one row per memory, file or skill. Round-robin: each
 * round gives every workspace that still has events one pass, so one large backlog never holds
 * back another. Runs as onebrain_worker through withWorkspaceWorker. Records no audit event
 * (worker bookkeeping). A workspace that fails is logged by id, error name and SQLSTATE, is not
 * retried in this run, and the others still run. `events` counts the events folded; `workspaces`
 * the workspaces that had at least one.
 */
export async function rollupUsage(
  deps: WorkerDeps,
  limits: { passRows: number; runRows: number } = { passRows: PASS_ROWS, runRows: RUN_ROWS },
): Promise<{ workspaces: number; events: number }> {
  // Ids only, across workspaces: a definer function granted to onebrain_worker (task 01).
  const listed = await deps.db.execute<{ id: string }>(
    sql`select usage_pending_workspaces() as id`,
  );
  const seen = new Set<string>();
  let events = 0;
  let pending = listed.map((row) => row.id);
  while (pending.length > 0 && events < limits.runRows) {
    const next: string[] = [];
    for (const workspaceId of pending) {
      const limit = Math.min(limits.passRows, limits.runRows - events);
      if (limit <= 0) break;
      try {
        const folded = await rollupPass(deps.db, workspaceId, limit);
        events += folded;
        if (folded > 0) seen.add(workspaceId);
        if (folded === limit) next.push(workspaceId);
      } catch (error) {
        // The error's name and SQLSTATE only: a database error's message holds the parameters.
        log.error('Could not roll up usage', {
          workspaceId,
          name: error instanceof Error ? error.name : 'Error',
          code: pgErrorCode(error),
        });
      }
    }
    pending = next;
  }
  return { workspaces: seen.size, events };
}

/**
 * The lock a pass, the daily delete and loop_drop_acted_ok (sql/324-stier-outcome-failure-wins.sql)
 * take on a workspace, so that one of them at a time changes its events.
 */
async function lockEvents(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`usage-rollup:${workspaceId}`}, 0))`,
  );
}

/**
 * One pass over one workspace, in one transaction: the next `limit` unrolled events, oldest
 * first, added into item_usage and marked rolled. Locked per workspace first: the principals of a
 * row are merged here from the row as read, so a second pass on the same workspace waits for this
 * one. Answers how many events it folded.
 */
async function rollupPass(db: Db, workspaceId: string, limit: number): Promise<number> {
  return withWorkspaceWorker(db, workspaceId, async (tx) => {
    await lockEvents(tx, workspaceId);
    const events = await tx.execute<EventRow>(sql`
      select id, item_kind, item_id, principal_id, event, at
        from usage_events
       where workspace_id = ${workspaceId} and rolled_at is null
       order by at, id
       limit ${limit}::int`);
    if (events.length === 0) return 0;
    const counted = events.flatMap((row) => {
      const counter = COUNTER_OF[row.event];
      return counter ? [{ ...row, counter }] : [];
    });
    const items = [...fold(counted).values()];
    await upsert(tx, workspaceId, items, await keptPrincipals(tx, workspaceId, items));
    await tx.execute(sql`
      update usage_events set rolled_at = now()
       where workspace_id = ${workspaceId}
         and id = any(${uuidArray(events.map((row) => row.id))}::uuid[])`);
    return events.length;
  });
}

/**
 * Deletes the rolled events older than KEEP_DAYS, for the daily purge-deleted job: in every
 * workspace, also one with no new events, one statement and one transaction each. No index holds
 * the old events, so the statement reads all of a workspace's; a pass every 5 minutes must not
 * (DEV-33897). Runs as onebrain_worker and records no audit event, as the rollup. A workspace that
 * fails is logged as there, and the others still run; the next day's run takes what is left.
 * `workspaces` counts those that had an event deleted.
 */
export async function pruneUsage(deps: {
  db: Db;
}): Promise<{ workspaces: number; failed: number; events: number }> {
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const listed = await deps.db.execute<{ id: string }>(sql`select stier_workspaces() as id`);
  const report = { workspaces: 0, failed: 0, events: 0 };
  for (const { id } of listed) {
    try {
      const { count } = await withWorkspaceWorker(deps.db, id, async (tx) => {
        await lockEvents(tx, id);
        return tx.execute(sql`
          delete from usage_events
           where workspace_id = ${id} and rolled_at is not null
             and at < now() - make_interval(days => ${KEEP_DAYS}::int)`);
      });
      if (count > 0) report.workspaces += 1;
      report.events += count;
    } catch (error) {
      report.failed += 1;
      log.error('Could not delete old usage events', {
        workspaceId: id,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return report;
}

/** The principals, reach and wrong principals stored for these items, keyed `<kind>:<id>`. */
async function keptPrincipals(
  tx: Tx,
  workspaceId: string,
  items: Folded[],
): Promise<Map<string, Kept>> {
  const rows = await tx.execute<{
    item_kind: string;
    item_id: string;
    principals: string[];
    reach: number;
    wrong_principals: string[];
  }>(sql`
    select u.item_kind, u.item_id, u.principals, u.reach, u.wrong_principals
      from item_usage u
      join unnest(${`{${items.map((item) => item.kind).join(',')}}`}::text[],
                  ${uuidArray(items.map((item) => item.id))}::uuid[]) as x(kind, id)
        on u.item_kind = x.kind and u.item_id = x.id
     where u.workspace_id = ${workspaceId}`);
  return new Map(
    rows.map((row) => [
      `${row.item_kind}:${row.item_id}`,
      {
        principals: [...row.principals],
        reach: row.reach,
        wrongPrincipals: [...row.wrong_principals],
      },
    ]),
  );
}

/**
 * An insert ... on conflict for every item of the batch, UPSERT_ITEMS at a time in the pass's
 * transaction: counters added, principals and wrong principals merged. It does not check that the
 * item still exists: when purge_deleted removes an item between this pass reading its events and
 * committing, the item's cleanup trigger can run before this row is visible and leave it behind.
 * Read item_usage joined to its item, as loadFactors does from memories, so a row left behind
 * counts nowhere.
 */
async function upsert(
  tx: Tx,
  workspaceId: string,
  items: Folded[],
  kept: Map<string, Kept>,
): Promise<void> {
  const rows = items.map((item) => {
    const before = kept.get(`${item.kind}:${item.id}`) ?? NOTHING_KEPT;
    const known = new Set(before.principals);
    const added = item.principals.filter((principal) => !known.has(principal));
    const principals = [...before.principals, ...added].slice(0, PRINCIPALS_KEPT);
    const wrongPrincipals = [
      ...new Set([...before.wrongPrincipals, ...item.wrongPrincipals]),
    ].slice(0, PRINCIPALS_KEPT);
    const c = item.counts;
    return sql`(${workspaceId}::uuid, ${item.kind}, ${item.id}::uuid, ${c.shown}::int,
                ${c.reads}::int, ${c.cited}::int, ${c.useful}::int, ${c.wrong}::int, ${c.not_relevant}::int,
                ${uuidArray(principals)}::uuid[], ${before.reach + added.length}::int,
                ${uuidArray(wrongPrincipals)}::uuid[],
                ${item.lastUsedAt ? item.lastUsedAt.toISOString() : null}::timestamptz)`;
  });
  for (let start = 0; start < rows.length; start += UPSERT_ITEMS) {
    await tx.execute(sql`
      insert into item_usage as u (workspace_id, item_kind, item_id, shown, reads, cited, useful,
                                   wrong, not_relevant, principals, reach, wrong_principals,
                                   last_used_at)
      values ${sql.join(rows.slice(start, start + UPSERT_ITEMS), sql`, `)}
      on conflict (workspace_id, item_kind, item_id) do update set
        shown = u.shown + excluded.shown,
        reads = u.reads + excluded.reads,
        cited = u.cited + excluded.cited,
        useful = u.useful + excluded.useful,
        wrong = u.wrong + excluded.wrong,
        not_relevant = u.not_relevant + excluded.not_relevant,
        principals = excluded.principals,
        reach = excluded.reach,
        wrong_principals = excluded.wrong_principals,
        last_used_at = greatest(u.last_used_at, excluded.last_used_at),
        updated_at = now()`);
  }
}
