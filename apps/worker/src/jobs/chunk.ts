import { type ChunkJob, chunkJob, log, QUEUES } from '@onebrain/core';
import { embedderFor, indexMemories, indexOwner } from '@onebrain/domain';
import { getEmbedder } from '../embed.ts';
import { getLoopDeps } from '../loop.ts';
import { type JobHandler, safeError } from '../work.ts';
import { sweepMarks } from './rebuild.ts';

/**
 * Chunks one file version or memory and, for an ordinary job, then embeds it with its workspace's
 * embedder. The payload holds ids only: indexOwner reads the owner inside withWorkspaceWorker for
 * the payload's workspace, and does nothing when it is not there, not live, or the workspace key
 * is not active. A bulk job writes chunks only, so it never reads the workspace's embedder. A
 * remote embedder gets all of the owner's new pieces in one go (embedMany); the local one has none. An
 * embedder that fails or refuses leaves the chunks for full text, and the job still succeeds: the
 * sweep's fill pass embeds them later. Where this server runs the loop, a memory's new vector is
 * checked against what was forgotten in its place (task 176). A job that fails drops the sweep's
 * owners mark: its owner may be from before it (a file or memory restored hours after it was
 * written), and the next sweep then looks at the whole day and queues it again.
 */
export const handle: JobHandler = async (deps, payload) => {
  try {
    await index(deps, payload);
  } catch (error) {
    delete sweepMarks.owners;
    throw error;
  }
};

const index: JobHandler = async (deps, payload) => {
  const job = chunkJob.parse(payload);
  const local = getEmbedder(deps.env);
  const { embedder } = job.bulk
    ? { embedder: local }
    : await embedderFor(deps, job.workspaceId, local);
  const { embed, embedMany, modelId } = embedder;
  const loop = deps.queue ? getLoopDeps(deps) : null;
  await indexOwner({ ...deps, embed, embedMany, modelId, loop }, job);
};

/**
 * One fetched batch: the bulk memory jobs of a workspace, when it has two or more of them, go
 * through indexMemories together, at the first of them the batch comes to. A job that leaves, and
 * every job of a set that threw, runs alone through `handle`, as every other job does (an ordinary
 * job, a file version, one memory, a payload that is not a chunk job). So a job fails or passes by
 * itself, as before, and only a job that embeds nothing is ever in a set. A memory with a second
 * job in the batch stays out too, so its jobs run in the batch's order: a set works its jobs ahead
 * of their turn, and a bulk job worked before the same memory's ordinary job would leave that one
 * a current memory to skip, and the memory without its vector until the sweep's fill pass. `done`
 * is true for a job its set left nothing to do for. With CHUNK_SETS false there are no sets: every
 * job runs alone.
 */
handle.batch = (payloads) => {
  const jobs = payloads.flatMap((payload) => {
    const job = chunkJob.safeParse(payload);
    return job.success ? [{ payload, job: job.data }] : [];
  });
  const jobsOf = new Map<string, number>();
  for (const { job } of jobs) jobsOf.set(job.ownerId, (jobsOf.get(job.ownerId) ?? 0) + 1);
  const sets = new Map<string, Map<unknown, ChunkJob>>();
  for (const { payload, job } of jobs) {
    if (job.ownerKind !== 'memory' || !job.bulk || jobsOf.get(job.ownerId) !== 1) continue;
    const set = sets.get(job.workspaceId) ?? new Map<unknown, ChunkJob>();
    sets.set(job.workspaceId, set.set(payload, job));
  }
  const settled = new Map<string, Promise<void>>();
  const done = new Set<unknown>();
  const one: JobHandler = async (deps, payload, signal, ...rest) => {
    const set = sets.get((payload as Partial<ChunkJob> | null)?.workspaceId ?? '');
    const job = set?.get(payload);
    if (!deps.env.CHUNK_SETS || !set || !job || set.size < 2) {
      return handle(deps, payload, signal, ...rest);
    }
    let run = settled.get(job.workspaceId);
    if (!run) {
      run = indexMemories(deps, job.workspaceId, [...set.values()], signal).then(
        (left) => {
          for (const [each, its] of set) if (!left.includes(its)) done.add(each);
        },
        (error) => {
          log.warn('A set of chunk jobs runs one by one', {
            workspaceId: job.workspaceId,
            jobs: set.size,
            error: safeError(error, QUEUES.chunk).message,
          });
        },
      );
      settled.set(job.workspaceId, run);
    }
    await run;
    if (!done.has(payload)) return handle(deps, payload, signal, ...rest);
  };
  one.done = (payload) => done.has(payload);
  return one;
};
