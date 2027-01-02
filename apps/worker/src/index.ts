import {
  createQueue,
  JOB_PAYLOADS,
  loadEnv,
  log,
  openStores,
  QUEUES,
  type QueueName,
  requireSetting,
  sendJob,
} from '@onebrain/core';
import { closeDb, createDb } from '@onebrain/db';
import {
  keyStoreMismatch,
  keysWithoutRecoveryCopy,
  openKeyStore,
  thresholds,
} from '@onebrain/domain';
import { jobs } from './jobs/index.ts';
import { unscheduleRetired } from './jobs/retired.ts';
import { closeLoopDeps } from './loop.ts';
import { startServer } from './server.ts';
import { stopWorker } from './stop.ts';
import { startWakes, stopBeside } from './wakes.ts';
import { batchesEnded, type JobDeps, startWorkers } from './work.ts';

const env = loadEnv();
const url = requireSetting(env, 'DATABASE_WORKER_URL');
const queue = createQueue(url, 'worker');
const { originals: files, transcripts, anchors } = await openStores(env);
/** Aborts when the worker is told to stop, before the queue waits for the jobs that run. */
const stopping = new AbortController();
const deps: JobDeps = {
  stopping: stopping.signal,
  db: createDb(url),
  keys: await openKeyStore(env),
  env,
  queue,
  ...(files ? { files } : {}),
  ...(transcripts ? { transcripts } : {}),
  ...(anchors ? { anchors } : {}),
};
// The wrong key file fails the start, instead of every job after a green deploy.
const mismatch = await keyStoreMismatch(deps.db, deps.keys);
if (mismatch) {
  log.error(mismatch);
  process.exit(1);
}
thresholds(env); // a mistyped LOOP_THRESHOLDS stops the start, not the first tick
queue.on('error', (error) => log.error('Queue error', { name: error.name }));
// Before the queue starts, so /embed answers (503 while the model loads) from the first moment.
const server = startServer(deps);
await queue.start();
await unscheduleRetired(queue);

// Each job of a batch settles on its own; one that throws fails only itself, stores only its
// error's name and SQLSTATE (work.ts), and pg-boss retries it.
await startWorkers(queue, deps, jobs);
// Keys in a cloud key service with no recovery copy: losing that key loses their workspaces. Said
// at each start, not only by a rewrap run. Where the keys are in a key file, this reads nothing.
// Not awaited: a count over every workspace delays no job and no /embed, and fails no start.
if (env.KEY_STORE !== 'local') {
  void keysWithoutRecoveryCopy(deps.db).then(
    (bare) => {
      if (bare === 0) return;
      log.warn('Active workspace keys have no recovery copy', {
        keys: bare,
        fix: `Set KEY_RECOVERY_PUBLIC_KEY and run node packages/domain/src/rewrap.ts --from ${env.KEY_STORE} --to ${env.KEY_STORE}`,
      });
    },
    (error: unknown) =>
      log.warn('Could not count the workspace keys with no recovery copy', {
        name: error instanceof Error ? error.name : 'Error',
      }),
  );
}
/**
 * What the worker sends itself, in UTC. A job with nothing to do returns at once: the loop's and the
 * dream's on a server without DATABASE_LOOP_URL, the transcripts move and the expiry
 * until somebody turned them on. An every-minute queue is `exclusive`: a send while a run goes on
 * is dropped. loop-summarize is sent by the tick, never scheduled.
 */
const SCHEDULES: [QueueName, cron: string][] = [
  [QUEUES.auditAnchor, '0 2 * * *'],
  // What was deleted more than 30 days ago goes for good, and counted usage events after 90 days.
  [QUEUES.purgeDeleted, '15 2 * * *'],
  [QUEUES.originalsSweep, '45 2 * * *'], // after the purge
  [QUEUES.transcriptsSweep, '50 2 * * *'],
  [QUEUES.transcriptExpire, '30 5 * * *'], // clear of the night's jobs
  [QUEUES.loopTick, '*/5 * * * *'],
  [QUEUES.loopBatch, '*/10 * * * *'],
  [QUEUES.loopSettle, '*/5 * * * *'], // where the loop is off: session outcomes, instruction scan
  [QUEUES.usageRollup, '*/5 * * * *'],
  [QUEUES.dreamTick, '20 * * * *'],
  [QUEUES.chunkContext, '35 * * * *'],
  // Measures only an endpoint whose newest calibration is a week old or none.
  [QUEUES.verifierCalibrate, '50 * * * *'],
  [QUEUES.memoryCounts, '*/5 * * * *'],
  // For every workspace with a folder map. Saving a map queues its own run.
  [QUEUES.folderProfiles, '15 */6 * * *'],
  [QUEUES.transcriptsMove, '* * * * *'],
  [QUEUES.messageCheckBoard, '* * * * *'],
  [QUEUES.messageSummaryTick, '* * * * *'],
  [QUEUES.messageWake, '* * * * *'],
  [QUEUES.wordsSettle, '* * * * *'],
];
// pg-boss stores a missing payload as null, which the strict schema refuses: send {}.
for (const [name, cron] of SCHEDULES) {
  await queue.schedule(name, cron, JOB_PAYLOADS[name].parse({}));
}
// Every 15 minutes: queue what was written but never chunked (a lost chunk job) since the last
// clean pass, and about once an hour of the whole last day (sweepIndex).
await queue.schedule(
  QUEUES.rebuildIndex,
  '*/15 * * * *',
  JOB_PAYLOADS[QUEUES.rebuildIndex].parse({ sweep: true }),
);
// Daily at 01:05 UTC: the same over every owner and chunk, whatever its age. Its own key: one
// schedule per key and queue, so the 15-minute one stays.
await queue.schedule(
  QUEUES.rebuildIndex,
  '5 1 * * *',
  JOB_PAYLOADS[QUEUES.rebuildIndex].parse({ sweep: true, full: true }),
  { key: 'full' },
);
// A message that needs an agent's wake webhook is called for at once (DEV-34829). A worker that cannot
// listen still starts: the minute's job then makes every call.
const wakes = await startWakes(deps).catch((error: unknown) => {
  log.error('Could not listen for wake webhooks: they are called once a minute', {
    name: error instanceof Error ? error.name : 'Error',
  });
  return null;
});
await sendJob(queue, QUEUES.verifierCalibrate, {});
log.info('Worker started', {
  queues: Object.keys(jobs),
  loopConcurrency: env.LOOP_CONCURRENCY,
  chunkConcurrency: env.CHUNK_CONCURRENCY,
  embedFillConcurrency: env.EMBED_FILL_CONCURRENCY,
  // false: the way back from DEV-35560 took (deploy/README.md, section 9).
  chunkSets: env.CHUNK_SETS,
});

/**
 * For the jobs that were told to stop: with the queue's 30 seconds, inside the 40 the container has.
 * The wake webhooks take none of them: they stop beside the queue, in less time than it has
 * (WAKES_STOP_MS in wakes.ts).
 */
const STOPPED_MS = 4_000;
/** What pg-boss's stop gives a running job, its default. */
const QUEUE_MS = 30_000;

async function shutdown(signal: string): Promise<void> {
  log.info('Shutting down', { signal });
  await stopWorker({
    // The wake webhooks stop with the queue (wakes.ts): `queue` alone here would leave them calling.
    queue: { stop: () => stopBeside(wakes, queue, stopping) },
    batchesEnded: () => batchesEnded(STOPPED_MS),
    server,
    serverMs: env.WORKER_EMBED_DRAIN_MS,
    jobsMs: QUEUE_MS + STOPPED_MS,
  });
  await closeLoopDeps();
  await closeDb(deps.db);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
