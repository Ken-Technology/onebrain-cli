import { rebuildJob } from '@onebrain/core';
import {
  embedderFor,
  REEMBED_PASS_MS,
  rebuildIndex,
  reembedWorkspace,
  type SweepMarks,
  sweepIndex,
} from '@onebrain/domain';
import { getEmbedder } from '../embed.ts';
import { getLoopDeps } from '../loop.ts';
import type { JobHandler } from '../work.ts';

/**
 * How far this worker's sweeps are clean (sweepIndex moves them). One worker runs the sweep, one
 * job at a time, so this process's memory is enough: after a restart the first pass reads a day.
 */
export const sweepMarks: SweepMarks = {};

/**
 * Rebuilds one workspace's index by queueing a bulk chunk job per live owner ({ force: true }
 * redoes owners already current), which writes chunks only; or ({ sweep: true }, every 15 minutes)
 * queues what was written but never chunked, in every workspace, continues unfinished re-embeds and
 * fills the chunks that have no vector yet, since its last clean pass and at most of the last day,
 * with the whole day of owners about once an hour ({ sweep: true, full: true }, nightly: of every
 * day); or ({ reembed: true }) re-embeds one
 * workspace's chunks with its current model for up to 10 minutes, never re-chunking. The sweep and the re-embed embed
 * for at most 10 minutes a pass, so neither nears pg-boss's 15-minute expiry; a sweep whose fills
 * ran out of time with work left queues the next sweep at once (sweepIndex). The payload only
 * names a workspace: what to index is read from the database, never from the payload.
 */
export const handle: JobHandler = async (deps, payload, signal) => {
  const job = rebuildJob.parse(payload);
  const local = getEmbedder(deps.env);
  // Where this server runs the loop, a memory's first vector is checked against what was
  // forgotten in its place (task 176).
  const loop = deps.queue ? getLoopDeps(deps) : null;
  if ('reembed' in job) {
    const { embedder } = await embedderFor(deps, job.workspaceId, local);
    await reembedWorkspace(
      { ...deps, loop },
      embedder,
      job.workspaceId,
      Date.now() + REEMBED_PASS_MS,
      signal,
    );
    return;
  }
  const { queue } = deps;
  if (!queue) throw new Error('A rebuild or the sweep sends chunk jobs: it needs the queue');
  if ('sweep' in job) {
    const { embed, embedMany, modelId } = local;
    await sweepIndex({ ...deps, queue, embed, embedMany, modelId, loop }, signal, {
      full: job.full === true,
      marks: sweepMarks,
    });
    return;
  }
  await rebuildIndex({ db: deps.db, queue }, job.workspaceId, { force: 'force' in job, signal });
};
