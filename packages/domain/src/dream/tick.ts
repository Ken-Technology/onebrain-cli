import { log, QUEUES, sendJob } from '@onebrain/core';
import { LoopNotReady, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { errorFields } from '../errors.ts';
import { loadLoopState } from '../loop/guard.ts';
import { thresholds } from '../loop/thresholds.ts';
import type { LoopDeps } from '../types.ts';
import { archiveWhileOff } from './steps/archive.ts';

/** The most places one workspace queues per check; the next check takes the rest, oldest pass first. */
export const DREAM_PLACES_PER_TICK = 50;
/** A run still queued or running this long after it was created is lost: the worker died, or the send failed. */
const LOST_AFTER_HOURS = 2;
/**
 * A place that never goes quiet for dreamQuietMinutes is due anyway once this many times
 * dreamEveryHours passed since its last pass, or since its oldest live memory before its first
 * (F11).
 */
const BUSY_PASS_AFTER = 3;
/**
 * A place whose last pass stopped short of its newest memory in a step (the merge, links or
 * contradictions budget, the job's signal, a wait: a point with an id, steps/resume.ts) is due
 * again this many hours after that pass started, so a backlog moves every hour instead of once a
 * day.
 */
const BACKLOG_AFTER_HOURS = 1;
/**
 * The check looks for a folder's newest live memory among this many of its newest, one row at a
 * time. No index holds only a folder's live memories, so in a folder where every memory is retired
 * the look would go through them all, each hour. Such a folder is read with the others like it
 * instead, each page once.
 */
export const NEWEST_LOOK = 1000;

/**
 * The hourly dream check (D12). For each workspace where the loop is on, one at a time: marks lost
 * runs failed, finds the places that are due, inserts one dream_runs row each, and after the
 * commit queues one dream-folder job per row with ids only. A place is a folder, or one person's
 * memories that have no folder. It is due when it holds a live memory, its folder is not deleted,
 * no run of it is queued or running, its newest live memory is at least dreamQuietMinutes old (or
 * BUSY_PASS_AFTER times dreamEveryHours passed since its last pass, so a place fed every hour still
 * gets one), and it never had a pass, or its last pass (done or failed) is at least
 * dreamEveryHours old, or at least dreamMinNew live memories are newer than that pass. It is due
 * too, quiet or not, when its latest pass that started stored a point short of the newest memory in
 * a step (merge_after_id, links_after_id or contradictions_after_id set) and started
 * BACKLOG_AFTER_HOURS ago or more. A workspace that fails, or a send that fails, is logged by name
 * and SQLSTATE and the next one runs. Calls no model. Answers the jobs it queued.
 *
 * Passes only where the loop is on: loop_workspaces() lists enabled workspaces only. Where it is
 * off, or was never on, the check runs the one step of a pass that calls no model itself, the
 * archive (archiveWhereOff, task 184). Answers the jobs it queued and the memories it archived.
 */
export async function dreamTick(deps: LoopDeps): Promise<{ queued: number; archived: number }> {
  // loop_workspaces() (72-loop-agent.sql): a definer function granted to onebrain_loop, ids only.
  const rows = await deps.db.execute<{ id: string }>(sql`select loop_workspaces() as id`);
  let queued = 0;
  for (const { id } of rows) {
    let runIds: string[];
    try {
      const state = await loadLoopState(deps, id);
      if (!state) continue;
      runIds = await withLoop(deps.db, id, (tx) => insertDueRuns(tx, deps, id));
    } catch (error) {
      // The key revoked or the agent gone since the check: the loop does nothing here, as in loadLoopState.
      if (error instanceof LoopNotReady) continue;
      logFailure('Dream check failed', { workspaceId: id }, error);
      continue;
    }
    for (const runId of runIds) {
      // A send that throws leaves its row queued: the check after 2 hours marks it failed. The next send still goes.
      try {
        if (await sendJob(deps.queue, QUEUES.dreamFolder, { workspaceId: id, runId })) queued += 1;
      } catch (error) {
        logFailure('Dream job send failed', { workspaceId: id, runId }, error);
      }
    }
  }
  return { queued, archived: await archiveWhereOff(deps) };
}

/**
 * The archive step where the loop is off, or was never on (S-tier D10, task 184): archiveWhileOff
 * over the whole workspace, one workspace at a time, in each that loop_tend_workspaces()
 * (packages/db/sql/316-stier-tend-everywhere.sql) names; that function gives a workspace with none
 * its one-brain agent, as the settle job's list does. No dream_runs row: a pass that ran only this
 * step would end done and move the start of merge, links and contradictions past what they never
 * read (steps/resume.ts). Hourly, as the pass's own check, not every 5 minutes with the settle job:
 * a workspace with many old memories in use is read in full each time. A workspace that fails is
 * logged by name and SQLSTATE and the next one runs. Answers the memories archived.
 */
async function archiveWhereOff(deps: LoopDeps): Promise<number> {
  const t = thresholds(deps.env);
  // A definer function granted to onebrain_loop, as loop_workspaces(): ids only.
  const rows = await deps.db.execute<{ id: string }>(
    sql`select loop_tend_workspaces(${t.archiveDays}::int, ${t.reverifyDays}::int) as id`,
  );
  let archived = 0;
  for (const { id } of rows) {
    try {
      archived += await archiveWhileOff(deps, { workspaceId: id });
    } catch (error) {
      // The key revoked since the list: nothing to do here, as in the loop above.
      if (error instanceof LoopNotReady) continue;
      logFailure('Dream archive failed', { workspaceId: id }, error);
    }
  }
  return archived;
}

function logFailure(message: string, ids: Record<string, string>, error: unknown): void {
  log.error(message, {
    ...ids,
    ...errorFields(error),
  });
}

/** Fails the lost runs, then inserts a queued run for each due place. Answers the new run ids. */
async function insertDueRuns(tx: Tx, deps: LoopDeps, workspaceId: string): Promise<string[]> {
  const t = thresholds(deps.env);
  await tx.execute(sql`
    update dream_runs set state = 'failed', finished_at = now()
     where workspace_id = ${workspaceId} and state in ('queued', 'running')
       and created_at <= now() - make_interval(hours => ${LOST_AFTER_HOURS})`);
  const rows = await tx.execute<{ id: string }>(sql`
    with recursive runs as materialized (
      -- Every place's runs in one read, one row a place, with its latest started run's backlog.
      -- Materialized, or the planner may go through them all again for each memory. Distinct on the
      -- place, so it knows the join below finds one row and hashes it, not sorts every live memory.
      -- A run has a folder or an owner, never both, so the one id names its place.
      select distinct on (place_id) coalesce(r.folder_node_id, r.owner_principal_id) as place_id,
             bool_or(r.state in ('queued', 'running')) over place as in_flight,
             max(r.created_at) over place as last_pass,
             (r.merge_after_id is not null or r.links_after_id is not null
              or r.contradictions_after_id is not null)
             and r.started_at <= now() - make_interval(hours => ${BACKLOG_AFTER_HOURS}) as backlog
        from dream_runs r
       where r.workspace_id = ${workspaceId}
      window place as (partition by coalesce(r.folder_node_id, r.owner_principal_id))
       order by place_id, r.started_at desc nulls last
    ), held as (
      -- Each folder that holds a memory: one look in the index for the next folder.
      (select m.folder_node_id as id from memories m
        where m.workspace_id = ${workspaceId} and m.folder_node_id is not null
        order by m.folder_node_id limit 1)
      union all
      select (select m.folder_node_id from memories m
               where m.workspace_id = ${workspaceId} and m.folder_node_id > h.id
               order by m.folder_node_id limit 1)
        from held h where h.id is not null
    ), looked as materialized (
      -- Each folder's newest live memory, when it is one of its NEWEST_LOOK newest. A folder's
      -- memories always by "=": "is not distinct from" uses no index, and each folder would read
      -- the whole table.
      select h.id, r.last_pass, r.backlog, newest.at
        from held h
        join nodes n on n.workspace_id = ${workspaceId} and n.id = h.id and n.deleted_at is null
        left join runs r on r.place_id = h.id
        left join lateral (
          select l.created_at as at
            from (select m.created_at, m.id, m.status, m.valid_to from memories m
                   where m.workspace_id = ${workspaceId} and m.folder_node_id = h.id
                   order by m.created_at desc, m.id desc limit ${NEWEST_LOOK}) l
           where l.status in ('unreviewed', 'accepted') and l.valid_to is null
           order by l.created_at desc, l.id desc limit 1) newest on true
       where r.in_flight is not true
    ), buried as (
      -- The other folders, in one read together, and no read when there are none (the bool_or).
      select m.folder_node_id as id, max(m.created_at) as at
        from memories m
       where (select bool_or(l.at is null) from looked l)
         and m.workspace_id = ${workspaceId}
         and m.folder_node_id = any(array(select l.id from looked l where l.at is null))
         and m.status in ('unreviewed', 'accepted') and m.valid_to is null
       group by m.folder_node_id
    ), places as (
      select l.id as folder_id, null::uuid as owner_id, coalesce(l.at, b.at) as newest,
             case when l.last_pass is null then
               (select m.created_at from memories m
                 where m.workspace_id = ${workspaceId} and m.folder_node_id = l.id
                   and m.status in ('unreviewed', 'accepted') and m.valid_to is null
                 order by m.created_at, m.id limit 1) end as oldest,
             l.last_pass, l.backlog, null::bigint as fresh
        from looked l
        left join buried b on b.id = l.id
       where coalesce(l.at, b.at) is not null
      union all
      select null, m.owner_principal_id, max(m.created_at), min(m.created_at),
             max(r.last_pass), bool_or(r.backlog),
             count(*) filter (where m.created_at > r.last_pass)
        from memories m
        left join runs r on r.place_id = m.owner_principal_id
       where m.workspace_id = ${workspaceId} and m.folder_node_id is null
         -- No database check stops a memory with neither; its run would break dream_runs_place_check.
         and m.owner_principal_id is not null
         and m.status in ('unreviewed', 'accepted') and m.valid_to is null
         and r.in_flight is not true
       group by m.owner_principal_id
    ), due as (
      select p.folder_id, p.owner_id
        from places p
       where p.backlog
          or ((p.newest <= now() - make_interval(mins => ${t.dreamQuietMinutes})
               or coalesce(p.last_pass, p.oldest)
                  <= now() - make_interval(hours => ${BUSY_PASS_AFTER * t.dreamEveryHours}))
              and (p.last_pass is null
                   or p.last_pass <= now() - make_interval(hours => ${t.dreamEveryHours})
                   -- A folder's new memories are counted here, and only up to dreamMinNew.
                   or coalesce(p.fresh, (select count(*) from (
                        select 1 from memories m
                         where m.workspace_id = ${workspaceId} and m.folder_node_id = p.folder_id
                           and m.status in ('unreviewed', 'accepted') and m.valid_to is null
                           and m.created_at > p.last_pass
                         limit ${t.dreamMinNew}) x)) >= ${t.dreamMinNew}))
       order by p.last_pass nulls first, p.folder_id nulls last, p.owner_id
       limit ${DREAM_PLACES_PER_TICK}
    )
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id)
    select ${workspaceId}::uuid, folder_id, owner_id from due
    returning id`);
  return rows.map((row) => row.id);
}
