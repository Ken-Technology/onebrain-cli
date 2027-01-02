import { log } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pgErrorCode } from '../errors.ts';
import { thresholds } from '../loop/thresholds.ts';
import { overdueFile } from '../salience/factors.ts';
import type { WorkerDeps } from '../types.ts';

/** Complete UTC days before today each run computes again: a late read or label still lands. */
export const QUALITY_ROLLUP_DAYS = 3;
/** How long after an item was shown a read, an action, a useful verdict or a citation counts as its use. */
export const USE_WINDOW_MINUTES = 60;

/**
 * The quality-rollup job (daily, 04:40 UTC, after the accuracy judge): for every workspace, the
 * last QUALITY_ROLLUP_DAYS complete UTC days of quality_daily, computed again from usage_events,
 * memories, improvements and quality_samples. One transaction per workspace deletes those days'
 * rows and writes them again, so a run counts nothing twice. Writes only rows with a number above
 * 0. Runs as onebrain_worker; records no audit event (worker bookkeeping). A workspace that fails
 * is logged by id, error name and SQLSTATE, and the others still run. Answers how many
 * (workspace, day) pairs got at least one row.
 */
export async function rollupQuality(deps: WorkerDeps): Promise<{ days: number }> {
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const listed = await deps.db.execute<{ id: string }>(sql`select stier_workspaces() as id`);
  let days = 0;
  for (const { id: workspaceId } of listed) {
    try {
      days += await rollupWorkspace(deps.db, workspaceId, thresholds(deps.env).reverifyDays);
    } catch (error) {
      // The error's name and SQLSTATE only: a database error's message holds the query's parameters.
      log.error('Could not roll up quality', {
        workspaceId,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return { days };
}

/**
 * One workspace, one transaction: the window's rows deleted, then computed and written again. A
 * memory shown is stale when it was archived by then; a file, when it was overdue for review then
 * by the loop's rule (overdueFile, with the loop's reverifyDays).
 */
async function rollupWorkspace(db: Db, ws: string, reverifyDays: number): Promise<number> {
  return withWorkspaceWorker(db, ws, async (tx) => {
    await tx.execute(sql`
      delete from quality_daily
       where workspace_id = ${ws}
         and day >= (now() at time zone 'UTC')::date - ${QUALITY_ROLLUP_DAYS}::int
         and day < (now() at time zone 'UTC')::date`);
    const within = sql`make_interval(mins => ${USE_WINDOW_MINUTES}::int)`;
    // Search shows a skill file as 'skill', and a read or a rating records it so too (DEV-15055);
    // rows written before that name the same node 'file'.
    const sameItem = sql`(sh.item_kind, case when sh.item_kind = 'skill' then 'file' end)`;
    const [result] = await tx.execute<{ days: number }>(sql`
      with span as (
        select (((now() at time zone 'UTC')::date - ${QUALITY_ROLLUP_DAYS}::int)::timestamp
                  at time zone 'UTC') as from_at,
               (((now() at time zone 'UTC')::date)::timestamp at time zone 'UTC') as to_at
      ), shown as (
        -- One row per item a call returned: its first shown event in the window, and when its use
        -- window ends. As the worker, u.at < sh.at + interval stayed a filter and each probe read
        -- every later event of the item; u.at < sh.until is an index condition (task 98).
        select distinct on (e.request_id, e.item_kind, e.item_id)
               e.request_id, e.item_kind, e.item_id, e.principal_id, e.at,
               e.at + ${within} as until, (e.at at time zone 'UTC')::date as day
          from usage_events e, span s
         where e.workspace_id = ${ws} and e.event = 'shown' and e.request_id is not null
           and e.at >= s.from_at and e.at < s.to_at
         order by e.request_id, e.item_kind, e.item_id, e.at
      ), pairs as (
        select sh.request_id, sh.day,
               exists (select 1 from usage_events u
                        where u.workspace_id = ${ws} and u.item_kind in ${sameItem}
                          and u.item_id = sh.item_id
                          and u.at >= sh.at and u.at < sh.until
                          and (u.event = 'cited'
                               or (u.event = 'read' and u.principal_id = sh.principal_id))) as hit,
               exists (select 1 from usage_events u
                        where u.workspace_id = ${ws} and u.item_kind in ${sameItem}
                          and u.item_id = sh.item_id
                          and u.at >= sh.at and u.at < sh.until
                          and (u.event = 'cited'
                               or (u.event in ('read', 'acted_ok', 'feedback_useful')
                                   and u.principal_id = sh.principal_id))) as used,
               case when sh.item_kind = 'memory'
                    then exists (select 1 from memories m
                                  where m.workspace_id = ${ws} and m.id = sh.item_id
                                    and m.archived_at is not null and m.archived_at <= sh.at)
                    else exists (select 1 from nodes n
                                  left join node_meta nm
                                    on nm.workspace_id = n.workspace_id and nm.node_id = n.id
                                  where n.workspace_id = ${ws} and n.id = sh.item_id
                                    and ${overdueFile(reverifyDays, sql`sh.at`)})
               end as stale
          from shown sh
      ), saved as (
        select (m.created_at at time zone 'UTC')::date as day, count(*)::int as n
          from memories m, span s
         where m.workspace_id = ${ws} and m.created_at >= s.from_at and m.created_at < s.to_at
         group by 1
      ), retired as (
        select (m.valid_to at time zone 'UTC')::date as day, count(*)::int as n
          from memories m, span s
         where m.workspace_id = ${ws} and m.status in ('retired', 'rejected')
           and m.valid_to >= s.from_at and m.valid_to < s.to_at
         group by 1
      ), applied as (
        select (coalesce(i.decided_at, i.created_at) at time zone 'UTC')::date as day,
               count(*)::int as n
          from improvements i, span s
         where i.workspace_id = ${ws} and i.applied_version is not null
           and i.origin is not null and i.origin <> 'revert'
           and coalesce(i.decided_at, i.created_at) >= s.from_at
           and coalesce(i.decided_at, i.created_at) < s.to_at
         group by 1
      ), reverted as (
        select (i.reverted_at at time zone 'UTC')::date as day, count(*)::int as n
          from improvements i, span s
         where i.workspace_id = ${ws} and i.reverted_at >= s.from_at and i.reverted_at < s.to_at
         group by 1
      ), samples as (
        select (q.sampled_at at time zone 'UTC')::date as day, q.folder_node_id, q.writer_kind,
               q.source_kind, q.label = 'right' as is_right
          from quality_samples q, span s
         where q.workspace_id = ${ws} and q.sampled_at >= s.from_at and q.sampled_at < s.to_at
      ), counted (day, metric, folder_node_id, writer_kind, source_kind, numerator, denominator) as (
        select day, 'hit', null::uuid, null::text, null::text,
               (count(distinct request_id) filter (where hit))::int, count(distinct request_id)::int
          from pairs group by day
        union all
        select day, 'used_after_recall', null, null, null,
               (count(*) filter (where used))::int, count(*)::int
          from pairs group by day
        union all
        select day, 'stale_use', null, null, null,
               (count(*) filter (where stale))::int, count(*)::int
          from pairs group by day
        union all
        select coalesce(r.day, sv.day), 'correction', null, null, null,
               coalesce(r.n, 0), coalesce(sv.n, 0)
          from retired r full join saved sv on sv.day = r.day
        union all
        select coalesce(rv.day, ap.day), 'revert', null, null, null,
               coalesce(rv.n, 0), coalesce(ap.n, 0)
          from reverted rv full join applied ap on ap.day = rv.day
        union all
        select day, 'accuracy', folder_node_id, null, null,
               (count(*) filter (where is_right))::int, count(*)::int
          from samples group by day, folder_node_id
        union all
        select day, 'junk', null, writer_kind, source_kind,
               (count(*) filter (where not is_right))::int, count(*)::int
          from samples group by day, writer_kind, source_kind
      ), written as (
        insert into quality_daily (workspace_id, day, metric, folder_node_id, writer_kind,
                                   source_kind, numerator, denominator)
        select ${ws}::uuid, day, metric, folder_node_id, writer_kind, source_kind,
               numerator, denominator
          from counted
         where numerator > 0 or denominator > 0
        on conflict on constraint quality_daily_unique
        do update set numerator = excluded.numerator, denominator = excluded.denominator
        returning day
      )
      select count(distinct day)::int as days from written`);
    return Number(result?.days ?? 0);
  });
}
