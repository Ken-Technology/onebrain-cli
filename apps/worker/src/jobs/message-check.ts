import { log, messageCheckBoardJob, messageCheckJob, messageCheckOlderJob } from '@onebrain/core';
import {
  checkForBoard,
  checkMessages,
  judgeOlderMessages,
  queueMessageCheck,
  queueOlderCheck,
  queueOlderChecks,
} from '@onebrain/domain';
import { getLoopDeps } from '../loop.ts';
import type { JobHandler } from '../work.ts';

/**
 * The messages of one workspace that wait for their check against the access rules, up to 20 a job
 * (checkMessages). When more wait, the next job is queued behind those of the other workspaces, so
 * one workspace's flood is checked in turns with everybody else's: at once when this job took its 20
 * and more are there, and at its end for what came meanwhile. On a server without the loop nobody
 * can judge them, so they are refused, and the senders' agents told: none waits for a model that
 * will not come.
 */
export const handle: JobHandler = async (deps, payload) => {
  const { workspaceId } = messageCheckJob.parse(payload);
  const { queue } = deps;
  const next = async () => {
    if (queue) await queueMessageCheck({ queue }, workspaceId);
  };
  const done = await checkMessages(deps, getLoopDeps(deps), workspaceId, { onMore: next });
  // Only a job that settled something queues the next: one that could settle nothing would be
  // followed by the same job for ever. What it left is found by the minute's job.
  if (done.left && done.delivered + done.refused > 0) await next();
};

/**
 * Every minute (checkForBoard), and first it queues the job of the older messages where something is left of
 * that (queueOlderChecks). On a server without the loop nobody can judge those, so none is queued. Logs counts
 * only, and nothing when it did nothing.
 */
export const handleBoard: JobHandler = async (deps, payload, signal) => {
  messageCheckBoardJob.parse(payload);
  const { queue } = deps;
  if (!queue) throw new Error('The check of messages sends jobs: it needs the queue');
  const loop = getLoopDeps(deps);
  if (loop) await queueOlderChecks({ db: deps.db, queue });
  const run = await checkForBoard({ ...deps, queue }, loop, signal ? { signal } : {});
  if (run.judged + run.again + run.failed > 0) log.info('Checked messages between agents', run);
};

/**
 * The messages of one workspace from before an access rule (judgeOlderMessages). A job that ran out of its minutes
 * goes on in a new one, queued behind those of other workspaces. One that waits, for the model or for a rule
 * that is still being applied, completes: the minute's job sends it again.
 */
export const handleOlder: JobHandler = async (deps, payload, signal) => {
  const { workspaceId } = messageCheckOlderJob.parse(payload);
  const { queue } = deps;
  const run = await judgeOlderMessages(
    deps,
    getLoopDeps(deps),
    workspaceId,
    signal ? { signal } : {},
  );
  if (run.outcome === 'more' && queue) await queueOlderCheck({ queue }, workspaceId);
  if (run.judged > 0) log.info('Checked older messages between agents', { workspaceId, ...run });
};
