import { log, memoryVerifyKey, QUEUES, sendJob } from '@onebrain/core';
import type { Ctx } from '../types.ts';

/**
 * Queues the verifier for one memory (S-tier D8): `memory-verify`, keyed by the memory id, so a
 * memory waits in the queue at most once. Called after the commit that wrote the row. A lost send
 * leaves the row `waiting`: the tick queues it once someone was shown it (loop/tick/queue-checks.ts),
 * at a lower `priority` than the default.
 */
export async function queueVerify(
  ctx: Pick<Ctx, 'queue'>,
  workspaceId: string,
  memoryId: string,
  options: { priority?: number } = {},
): Promise<void> {
  const job = { workspaceId, memoryId };
  try {
    await sendJob(ctx.queue, QUEUES.memoryVerify, job, {
      singletonKey: memoryVerifyKey(job),
      ...options,
    });
  } catch (error) {
    log.warn('Could not queue the memory verifier', { workspaceId, name: (error as Error).name });
  }
}
