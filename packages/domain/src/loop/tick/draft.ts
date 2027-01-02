import { BULK_PRIORITY, loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import type { LoopDeps } from '../../types.ts';
import { usesBatch } from '../batches.ts';
import type { LoopState } from '../guard.ts';
import { dueTargets } from '../propose/select.ts';

/**
 * The tick's draft step: one loop-propose job per due target. A workspace whose drafts go through
 * a batch endpoint gets none here: the loop-batch job takes the same targets from dueDrafts. A
 * batch workspace on an endpoint without a batch route gets direct jobs at low priority. A target
 * whose job already waits is not counted (the queue keeps one per key). A send that throws ends
 * the step; the next tick selects the same targets again.
 */
export async function queueDrafts(deps: LoopDeps, state: LoopState): Promise<number> {
  if (usesBatch(deps, state, 'draft')) return 0;
  const jobs = await withLoop(deps.db, state.workspaceId, (tx) => dueTargets(tx, deps, state));
  let sent = 0;
  for (const job of jobs) {
    const id = await sendJob(deps.queue, QUEUES.loopPropose, job, {
      singletonKey: loopProposeKey(job),
      ...(state.mode === 'batch' ? { priority: BULK_PRIORITY } : {}),
    });
    if (id) sent++;
  }
  return sent;
}
