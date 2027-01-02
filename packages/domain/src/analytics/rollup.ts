import { log } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pgErrorCode } from '../errors.ts';

/** Audit events one pass reads from one workspace, in one transaction. */
export const ROLLUP_PASS_ROWS = 5_000;
/** Audit events one run reads at most, across workspaces. What is left waits for the next run. */
export const ROLLUP_RUN_ROWS = 50_000;

export type RollupReport = {
  workspaces: number; // that had at least one event read in this run
  passes: number; // that committed
  events: number; // audit events read, counted or not
  failed: number; // passes that threw; their workspace waits for the next run
};

/**
 * The activity-rollup job (every 15 minutes): for every workspace, the audit events after its
 * cursor, in seq order, added up into activity_daily by UTC day, kind, actor, channel and node.
 * Round-robin: each round gives every workspace that still has events one pass, so one large
 * backlog never holds back another workspace. Workspaces come oldest cursor first
 * (104-activity-rollup.sql), so the ones a spent budget left out lead the next run.
 * Runs as onebrain_worker through withWorkspaceWorker.
 * Records no audit event (worker bookkeeping). A workspace that fails is logged by id, error name
 * and SQLSTATE, is not retried in this run, and the others still run.
 */
export async function rollupActivity(
  deps: { db: Db },
  limits: { passRows: number; runRows: number } = {
    passRows: ROLLUP_PASS_ROWS,
    runRows: ROLLUP_RUN_ROWS,
  },
): Promise<RollupReport> {
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const listed = await deps.db.execute<{ id: string }>(
    sql`select activity_rollup_workspaces() as id`,
  );
  const report: RollupReport = { workspaces: 0, passes: 0, events: 0, failed: 0 };
  const seen = new Set<string>();
  let pending = listed.map((row) => row.id);
  while (pending.length > 0 && report.events < limits.runRows) {
    const next: string[] = [];
    for (const workspaceId of pending) {
      const limit = Math.min(limits.passRows, limits.runRows - report.events);
      if (limit <= 0) break;
      try {
        const read = await rollupPass(deps.db, workspaceId, limit);
        report.passes += 1;
        report.events += read;
        if (read > 0) seen.add(workspaceId);
        if (read === limit) next.push(workspaceId);
      } catch (error) {
        report.failed += 1;
        // The error's name and SQLSTATE only: a database error's message holds the query's parameters.
        log.error('Could not roll up activity', {
          workspaceId,
          name: error instanceof Error ? error.name : 'Error',
          code: pgErrorCode(error),
        });
      }
    }
    pending = next;
  }
  report.workspaces = seen.size;
  return report;
}

/**
 * One pass over one workspace, in one transaction: the next `limit` audit events after the
 * cursor, counted into activity_daily, and the cursor moved past them. The cursor row is locked
 * first, so a second pass on the same workspace waits and then reads the moved cursor: an event
 * is never counted twice. seq is gapless and committed in order (03-audit.sql takes a
 * transaction-long advisory lock per workspace), so nothing is skipped. Answers how many events it
 * read, counted or not.
 */
export async function rollupPass(db: Db, workspaceId: string, limit: number): Promise<number> {
  return withWorkspaceWorker(db, workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into activity_cursor (workspace_id) values (${workspaceId})
      on conflict (workspace_id) do nothing`);
    const [cursor] = await tx.execute<{ last_seq: string | number }>(sql`
      select last_seq from activity_cursor where workspace_id = ${workspaceId} for update`);
    const lastSeq = String(cursor?.last_seq ?? 0);
    // The next `limit` events by (workspace_id, seq); each one turns into the kinds it adds to (a
    // search with no result adds to search and to search_empty); the counts are upserted, grouped
    // by exactly the six key columns so one statement never touches a row twice. A node is kept
    // only for a read of a node that still has a row and is shared with the workspace: a private
    // node, or one that is gone, is counted with none. `written` runs to completion although the
    // final select does not read it.
    const [result] = await tx.execute<{ events: number; last_seq: string | null }>(sql`
      with batch as (
        select e.seq, e.occurred_at, e.actor_principal_id, e.action, e.resource_id, e.detail,
               e.via, e.outcome
          from audit_events e
         where e.workspace_id = ${workspaceId} and e.seq > ${lastSeq}::bigint
         order by e.seq
         limit ${limit}::int
      ), counted as (
        select (b.occurred_at at time zone 'UTC')::date as day,
               k.kind,
               b.actor_principal_id as actor_id,
               -- 'api' (a bearer token on REST that is not the web app's) counts as 'rest', the
               -- channel analytics calls Web and API.
               case when b.via = 'api' then 'rest'
                    when b.via in ('rest', 'mcp', 'cli', 'desktop', 'worker') then b.via
                    else 'unknown' end as via,
               case when k.kind in ('file_read', 'skill_read') and n.visibility = 'workspace'
                    then b.resource_id end as resource_id,
               b.occurred_at
          from batch b
          cross join lateral (values
            (case
               when b.action = 'search' then 'search'
               when b.action = 'file.read' then 'file_read'
               when b.action = 'skill.read' then 'skill_read'
               when b.action = 'memory.create'
                    and coalesce(b.detail ->> 'duplicate', '') <> 'true' then 'memory_saved'
               -- The loop's saves (loop/save.ts): new, different and corrects are a new memory
               -- (a corrects pair's older statement is saved already retired); same only adds a
               -- quote to one that exists.
               when b.action = 'loop.merge' and b.detail ->> 'decision' <> 'same' then 'memory_saved'
               when b.action = 'improvement.accept' then 'improvement_accepted'
               when b.action = 'improvement.dismiss' then 'improvement_dismissed'
             end),
            (case when b.action = 'search' and b.detail ->> 'count' = '0' then 'search_empty' end)
          ) as k(kind)
          left join nodes n
            on n.workspace_id = ${workspaceId} and n.id = b.resource_id
           and b.action in ('file.read', 'skill.read')
         where k.kind is not null and b.outcome = 'ok'
      ), written as (
        insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
        select ${workspaceId}::uuid, day, kind, actor_id, via, resource_id, count(*)::int, max(occurred_at)
          from counted
         group by day, kind, actor_id, via, resource_id
        on conflict (workspace_id, day, kind, actor_id, via, resource_id)
        do update set count = activity_daily.count + excluded.count,
                      last_at = greatest(activity_daily.last_at, excluded.last_at)
        returning 1
      )
      select count(*)::int as events, max(seq)::text as last_seq from batch`);
    const events = Number(result?.events ?? 0);
    if (events > 0 && result?.last_seq) {
      await tx.execute(sql`
        update activity_cursor set last_seq = ${result.last_seq}::bigint, updated_at = now()
         where workspace_id = ${workspaceId}`);
    }
    return events;
  });
}
