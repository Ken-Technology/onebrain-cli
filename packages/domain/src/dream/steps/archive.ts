import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { type LoopState, loopCaller } from '../../loop/guard.ts';
import { thresholds } from '../../loop/thresholds.ts';
import type { LoopDeps } from '../../types.ts';
import type { DreamRun } from '../steps.ts';

/** The most memories one run archives, oldest first; the next pass takes the rest. */
export const ARCHIVE_PER_RUN = 200;

/**
 * The dream pass's archive step (D10). In the run's place only, a live memory is archived when it
 * is unreviewed (one a person accepted stays, whatever its tier), unconfirmed (tier 3 or higher, a
 * null tier reading as 4; one distinct source between its own and its evidence; never cited by a
 * change, in the rollup or in the events), at least archiveDays old, and has no use newer than
 * archiveDays: no item_usage.last_used_at (read, cited, feedback_useful) and no unrolled
 * read or feedback_useful event. `shown` is not use; a restore records a read, so the
 * next pass keeps a memory a restore brought back. One a person decided about (overruleMemory)
 * stays too: that is a use, and only a live one can take in what the same people say again.
 * The memory keeps valid_to null (it did not stop being true), its chunks and its vector; it gets
 * status archived, archived_at and the status it had in prior_status, so a restore puts it back.
 * Rows another transaction holds are skipped. One memory.archive event per memory, after every
 * write. Calls no model. Answers how many it archived.
 */
export async function archiveUnused(deps: LoopDeps, run: DreamRun): Promise<number> {
  // The loop role's policies stop at the workspace: this condition keeps places apart.
  const inPlace = run.folderNodeId
    ? sql`m.folder_node_id = ${run.folderNodeId}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${run.ownerPrincipalId})`;
  return archive(deps, run.workspaceId, inPlace, { runId: run.id });
}

/**
 * The same step where the loop is off, or was never on (task 184): no dream pass runs there, so
 * the hourly dream check (dreamTick) runs this in each such workspace, over every place a pass
 * would visit at once (a folder that is not deleted, or a person's memories that have no folder),
 * ARCHIVE_PER_RUN memories a run, oldest first. Its memory.archive events name no run. Calls no
 * model.
 * One more use counts here (task 188): `shown` events newer than archiveDays from two or more
 * distinct principals. With the loop off nothing writes cited (a change the loop applied), so
 * without it a memory that search, recall and the
 * brief show to people and agents every day would be archived because nobody called `read` on
 * it. This is one reason a `shown` is recorded, and it needs one a day of each (recordUse,
 * usage/record.ts). One principal's shows are not use, as in the pass. Rolled events are kept 90 days
 * (KEEP_DAYS, usage/rollup.ts): with an archiveDays above that, only the last 90 days of shows
 * count.
 */
export async function archiveWhileOff(
  deps: LoopDeps,
  state: Pick<LoopState, 'workspaceId'>,
): Promise<number> {
  const inAPlace = sql`((m.folder_node_id is null and m.owner_principal_id is not null)
    or exists (select 1 from nodes f
                where f.workspace_id = m.workspace_id and f.id = m.folder_node_id
                  and f.deleted_at is null))`;
  // Both read usage_events_item_idx (workspace, kind, item, at) and stop at their first match: one
  // show newer than archiveDays (f), then one by another principal (v).
  const since = archivedBefore(deps);
  const shownToTwo = sql`exists (select 1 from usage_events v
     where v.workspace_id = m.workspace_id and v.item_kind = 'memory' and v.item_id = m.id
       and v.at > ${since} and v.event = 'shown'
       and v.principal_id <> (select f.principal_id from usage_events f
                               where f.workspace_id = m.workspace_id and f.item_kind = 'memory'
                                 and f.item_id = m.id and f.at > ${since} and f.event = 'shown'
                               limit 1))`;
  return archive(deps, state.workspaceId, sql`${inAPlace} and not ${shownToTwo}`, {});
}

/** archiveDays ago: a memory older than this with no use newer than this is archived. */
const archivedBefore = (deps: LoopDeps) =>
  sql`now() - make_interval(days => ${thresholds(deps.env).archiveDays})`;

/** Archives the unused memories of the workspace that match `where` on `m`, as archiveUnused says. */
async function archive(
  deps: LoopDeps,
  workspaceId: string,
  where: SQL,
  detail: Record<string, string>,
): Promise<number> {
  const since = archivedBefore(deps);
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const archived = await tx.execute<{ id: string; on_behalf_of: string | null }>(sql`
      with picked as (
        select m.id from memories m
         where m.workspace_id = ${workspaceId} and ${where}
           and m.status = 'unreviewed' and m.valid_to is null
           and coalesce(m.source_tier, 4) >= 3
           and m.created_at <= ${since}
           and not exists (select 1 from memory_access a
                 where a.workspace_id = m.workspace_id and a.memory_id = m.id
                   and a.state = 'overruled')
           and (select count(distinct s.id) from (
                  select m.source_item_id as id
                  union
                  select e.source_item_id from memory_evidence e
                   where e.workspace_id = m.workspace_id and e.memory_id = m.id) s) <= 1
           and not exists (select 1 from memory_targets t
                 where t.workspace_id = m.workspace_id and t.memory_id = m.id
                   and t.state = 'cited')
           and not exists (select 1 from item_usage u
                 where u.workspace_id = m.workspace_id and u.item_kind = 'memory'
                   and u.item_id = m.id and (u.cited > 0 or u.last_used_at > ${since}))
           and not exists (select 1 from usage_events v
                 where v.workspace_id = m.workspace_id and v.item_kind = 'memory'
                   and v.item_id = m.id
                   and (v.event = 'cited'
                        or (v.event in ('read', 'feedback_useful') and v.at > ${since})))
         order by m.created_at, m.id
         limit ${ARCHIVE_PER_RUN}
         for update of m skip locked)
      update memories m
         set status = 'archived', archived_at = now(), prior_status = m.status
        from picked
       where m.workspace_id = ${workspaceId} and m.id = picked.id
      returning m.id, m.on_behalf_of`);
    for (const row of archived) {
      await recordAudit(tx, loopCaller(workspaceId, agentId, row.on_behalf_of), {
        action: 'memory.archive',
        resourceKind: 'memory',
        resourceId: row.id,
        detail,
      });
    }
    return archived.length;
  });
}
