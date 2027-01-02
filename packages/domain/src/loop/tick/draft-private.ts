import { loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { DraftJob, LoopDeps } from '../../types.ts';
import type { LoopState } from '../guard.ts';
import { MAX_JOB_MEMORIES, SET_BACK, SINCE_FIRST_ON } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';

type Due = { node_id: string; owner: string; memory_ids: string[] };

/**
 * The tick's step for private memories, for one workspace. A private memory (no folder, one owner)
 * feeds nothing shared, so task 12's step never takes it. Here, per file in the owner's private
 * space (me/) and owner (S-tier D4: never a shared file): when at least draftMinWaiting of that
 * owner's private memories wait on a file, one has waited draftMaxWaitDays since its row was made,
 * or a supersede set one back (SET_BACK), one loop-propose job is sent with privateTo set.
 * Memories count when made or checked since the loop's first switch-on (SINCE_FIRST_ON), and a
 * row that was set back whatever its age.
 * Task 12's draft then writes a deferred proposal only that person sees, and the gate applies or
 * drops it (loop/gates/private.ts; packages/db/sql/78-private-improvements.sql). A private memory
 * that waits on a shared file makes no job. Only waiting rows make a file due, as in
 * propose/select.ts. The job also carries the rows considered at a version the file has since
 * left, so the draft sees them again; rows considered at the file's version stay out.
 *
 * Never a file an admin locked for the loop (loop_locked, 87-loop-lock.sql).
 *
 * Not when that owner already has an open (pending or deferred) proposal of theirs on the file,
 * private or shared by them. Strongest evidence first. The job is a direct call in every mode: the
 * batch job collects shared drafts only, and a private draft is one person's.
 *
 * Reads ids and counts and writes nothing, so it records no audit event: loop.propose follows when
 * the draft is written. Answers the number of jobs sent.
 */
export async function queuePrivateDrafts(deps: LoopDeps, state: LoopState): Promise<number> {
  const t = thresholds(deps.env);
  const ws = state.workspaceId;
  const waitedSince = new Date(
    deps.now().getTime() - t.draftMaxWaitDays * 86_400_000,
  ).toISOString();
  const due = await withLoop(deps.db, ws, async (tx) => [
    ...(await tx.execute<Due>(sql`
      with open_rows as (
        select t.node_id, t.memory_id, t.score, t.state, t.created_at, m.owner_principal_id as owner,
               ${SET_BACK} as set_back
          from memory_targets t
          join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
          join nodes n on n.workspace_id = t.workspace_id and n.id = t.node_id
         where t.workspace_id = ${ws}
           and (t.state = 'waiting'
                or (t.state = 'considered' and t.considered_version is distinct from n.current_version))
           and m.folder_node_id is null and m.owner_principal_id is not null
           and (m.valid_to is null or m.valid_to > now()) and m.status in ('unreviewed', 'accepted')
           and (${SINCE_FIRST_ON(state)} or ${SET_BACK})
           and n.kind = 'file' and n.deleted_at is null and coalesce(n.current_version, 0) > 0
           -- D4: a private memory folds only into its owner's private files (me/), never a shared one.
           and n.visibility = 'private' and n.owner_principal_id = m.owner_principal_id
           and not loop_locked(n.id)
      ),
      due as (
        select node_id, owner, sum(score)::float8 as strength,
               to_jsonb((array_agg(memory_id order by (state = 'waiting') desc, score desc, memory_id))[1:${MAX_JOB_MEMORIES}::int]) as memory_ids
          from open_rows
         group by node_id, owner
        having count(*) filter (where state = 'waiting') >= ${t.draftMinWaiting}
            or min(created_at) filter (where state = 'waiting') <= ${waitedSince}::timestamptz
            or bool_or(set_back)
      )
      select d.node_id, d.owner, d.memory_ids
        from due d
       where owner_can_read(d.owner, d.node_id)
         and not exists (
           select 1 from improvements i
            where i.workspace_id = ${ws} and i.node_id = d.node_id and i.status in ('pending', 'deferred')
              and (i.private_to = d.owner or i.shared_by = d.owner))
       order by d.strength desc, d.node_id, d.owner`)),
  ]);
  // After the commit: one job per due file and owner.
  let sent = 0;
  for (const row of due) {
    const job: DraftJob = {
      workspaceId: ws,
      kind: 'edit',
      nodeId: row.node_id,
      privateTo: row.owner,
      memoryIds: row.memory_ids,
    };
    await sendJob(deps.queue, QUEUES.loopPropose, job, { singletonKey: loopProposeKey(job) });
    sent += 1;
  }
  return sent;
}
