import {
  BULK_PRIORITY,
  type ChunkJob,
  chunkKey,
  insertJobs,
  type JobInserter,
  QUEUES,
  sendJob,
} from '@onebrain/core';
import type { Ctx } from '../types.ts';

/**
 * Queues a file version or a memory for chunking and embedding. The job holds ids only. One
 * waiting job per owner: a second send while one waits is dropped (the chunk queue is `short`),
 * except that a `force` job has a key of its own (chunkKey). `bulk` (an import) waits behind every
 * ordinary write and writes chunks only: the sweep's fill pass embeds them (embeddings/reembed.ts).
 */
export async function enqueueChunk(
  ctx: Pick<Ctx, 'queue'>,
  job: ChunkJob,
  options: { bulk?: boolean } = {},
): Promise<void> {
  await sendJob(ctx.queue, QUEUES.chunk, options.bulk ? { ...job, bulk: true } : job, {
    singletonKey: chunkKey(job),
    ...(options.bulk ? { priority: BULK_PRIORITY } : {}),
  });
}

/**
 * Queues many owners at once, as bulk jobs, in one insert: a rebuild's page or the sweep's pass,
 * where a send per owner would take minutes in a large workspace. An owner whose job still waits keeps
 * that one, as with enqueueChunk.
 */
export async function enqueueChunks(
  queue: Pick<JobInserter, 'insert'>,
  jobs: ChunkJob[],
): Promise<void> {
  await insertJobs(
    queue,
    QUEUES.chunk,
    jobs.map((job) => ({
      payload: { ...job, bulk: true },
      singletonKey: chunkKey(job),
      priority: BULK_PRIORITY,
    })),
  );
}
