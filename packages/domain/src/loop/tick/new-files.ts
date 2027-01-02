import { log, loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import type { DraftJob, LoopDeps } from '../../types.ts';
import { clusterMemories, untargetedMemories } from '../cluster.ts';
import type { LoopState } from '../guard.ts';
import { newFileFolders } from '../propose/new-file.ts';
import { thresholds } from '../thresholds.ts';

const MAX_MEMORIES = 60; // the loop-propose payload holds at most 60 ids

/**
 * The tick's step for new files. Memories made or checked since the loop was first switched on
 * (SINCE_FIRST_ON: a later off and on drops none of them; older ones are the first pass's, until
 * the hold of a draft it sent them in is over: regroup_at, so a first-pass new-file draft that
 * waited is grouped here) that the target search found no file or skill for, grouped by closeness
 * inside one shared folder: each group of newFileMin or more becomes one loop-propose job (kind
 * new-file, nodeId the folder), the largest group of each folder only. Private memories are left
 * alone. Sent in direct and batch mode alike. Calls no model and writes nothing: prepareNewFile
 * and applyNewFile check everything again. Returns the number of jobs queued.
 */
export async function queueNewFiles(deps: LoopDeps, state: LoopState): Promise<number> {
  const t = thresholds(deps.env);
  const { memories, folders } = await withLoop(deps.db, state.workspaceId, async (tx) => {
    const found = await untargetedMemories(tx, deps, { firstEnabledAt: state.firstEnabledAt });
    const ids = [...new Set(found.flatMap((m) => (m.folderNodeId ? [m.folderNodeId] : [])))];
    const shared = await newFileFolders(tx, ids);
    return {
      memories: found.filter((m) => m.folderNodeId !== null && shared.has(m.folderNodeId)),
      folders: shared,
    };
  });
  const done = new Set<string>();
  let queued = 0;
  for (const group of clusterMemories(memories, t.clusterFloor)) {
    const folder = folders.get(group[0]?.folderNodeId ?? '');
    if (!folder || group.length < t.newFileMin || done.has(folder.id)) continue;
    done.add(folder.id);
    const job: DraftJob = {
      workspaceId: state.workspaceId,
      kind: 'new-file',
      nodeId: folder.id,
      privateTo: null,
      memoryIds: group.slice(0, MAX_MEMORIES).map((m) => m.id),
    };
    try {
      const sent = await sendJob(deps.queue, QUEUES.loopPropose, job, {
        singletonKey: loopProposeKey(job),
      });
      if (sent) queued += 1;
    } catch (error) {
      log.warn('Could not queue a new-file draft', {
        workspaceId: state.workspaceId,
        name: (error as Error).name,
      });
    }
  }
  return queued;
}
