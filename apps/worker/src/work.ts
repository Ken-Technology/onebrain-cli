import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Env,
  type Job,
  type JobResult,
  log,
  type PgBoss,
  QUEUES,
  type QueueName,
  type WorkerQueue,
  type WorkOptions,
} from '@onebrain/core';
import { pgErrorCode, pgRefusal, type WorkerDeps } from '@onebrain/domain';
import { setNotify, wakeReaders } from './pickup.ts';

/**
 * What the worker gives each job: its connection, key store and settings, and its queue. `stopping`
 * aborts as soon as the worker is told to stop, where a job's own signal does only when the queue has
 * waited its 30 seconds for it: for a job that waits for somebody else's server.
 */
export type JobDeps = WorkerDeps & { queue: WorkerQueue; stopping?: AbortSignal };
/**
 * Handles one job's payload. A handler that loops stops when `signal` aborts. `retryCount` is
 * pg-boss's count of the attempts before this one, so a handler knows its last. Only a rebuild and
 * the sweep need to send jobs (the sweep also queues its own next pass); an erasure and the context
 * backfill queue a full sweep when the queue is there, else the nightly one does their part. So a
 * caller that replays other jobs (the acceptance tests) may leave out the queue.
 */
export type JobHandler = ((
  deps: WorkerDeps & Partial<Pick<JobDeps, 'queue' | 'stopping'>>,
  payload: unknown,
  signal?: AbortSignal,
  retryCount?: number,
) => Promise<void>) & {
  /**
   * For a queue read many jobs a fetch: the handler of one fetched batch, given all its payloads
   * before the first runs, so it can do the work of several in one go. It is still called once
   * for each job, in order, and throws what that job failed with (the chunk queue: jobs/chunk.ts).
   */
  batch?: (payloads: unknown[]) => JobHandler;
  /**
   * On the handler `batch` answered: whether it has already done the work of the job with this
   * payload, so that a call for it has nothing left to do. runBatch asks it for a job whose signal
   * is aborted, and completes such a job instead of failing it into a retry.
   */
  done?: (payload: unknown) => boolean;
};

/**
 * How each queue is read. pg-boss's default is one job per fetch every 2 seconds; the chunk queue
 * takes 20 at a time and looks again after half a second, so a large backlog drains at the
 * embedder's pace rather than the poll's. The other queues see a job every few minutes at most.
 * The interval is the pace of a backlog. An idle reader looks that often only with JOB_PICKUP=poll,
 * and for the queues that stay polled (PICKUP in pickup.ts: key-revoke, erasure);
 * else an insert or a look for all queues wakes it.
 *
 * The loop's three queues that hold a model call of up to a minute are read one job per fetch, so
 * a fetched job is alone under its 15 minutes. loop-extract and loop-merge get LOOP_CONCURRENCY
 * readers each (pg-boss's localConcurrency): a reader fetches, runs and settles one job, then
 * fetches the next, so a slow call holds its own reader and none of the others, and the jobs
 * running at once are never more than the readers. 1, the default, is one reader per queue.
 * loop-propose keeps its one reader: a draft changes files, and a backfill does not wait on it.
 *
 * A reader runs its batch's jobs one after another (runBatch) and fetches the next batch only when
 * they are done; pg-boss waits out the rest of the half second only after a batch that took less.
 * So a chunk reader that runs every job alone goes at one job's round trips to the database,
 * whatever the machine (measured: 41 jobs a second, the database server three
 * quarters idle). The bulk memory jobs of a batch (a restore's, a rebuild's, an import's) are
 * worked as a set, in a few round trips for all of them (jobs/chunk.ts, DEV-35560). After a full
 * batch its reader fetches again at once (burstWhenBatchFull) and no longer waits out the half
 * second, which held it at 40 jobs a second whatever a batch took; a fetch that brings fewer than
 * 20 is followed by the usual wait, so an empty queue is looked at as often as before. So is a
 * full batch in which a job failed (paced): jobs that fail at once are not what to hurry for. With
 * CHUNK_SETS false none of it holds: every chunk job runs alone and the options are the ones from
 * before, the way back that needs no deploy.
 * CHUNK_CONCURRENCY, set for the hours after a restore, gives the chunk queue that many readers
 * of 20 each; 1, the default, adds nothing to its options.
 * Two chunk jobs for one node at once are safe: writeChunks takes the node's (or the memory's)
 * lock before it replaces its chunks (chunks/index-owner.ts).
 */
export function workOptions(
  env: Pick<Env, 'LOOP_CONCURRENCY' | 'CHUNK_CONCURRENCY' | 'CHUNK_SETS'>,
): Record<QueueName, WorkOptions> {
  const calls: WorkOptions = { batchSize: 1, localConcurrency: env.LOOP_CONCURRENCY };
  const chunk: WorkOptions = {
    batchSize: 20,
    pollingIntervalSeconds: 0.5,
    ...(env.CHUNK_SETS ? { burstWhenBatchFull: true } : {}),
  };
  return {
    [QUEUES.chunk]:
      env.CHUNK_CONCURRENCY > 1 ? { ...chunk, localConcurrency: env.CHUNK_CONCURRENCY } : chunk,
    [QUEUES.rebuildIndex]: {},
    [QUEUES.auditAnchor]: {},
    [QUEUES.keyRevoke]: {},
    [QUEUES.purgeDeleted]: {},
    [QUEUES.originalsSweep]: {},
    [QUEUES.activityRollup]: {},
    [QUEUES.loopTick]: {},
    [QUEUES.loopBatch]: {},
    [QUEUES.loopExtract]: calls,
    [QUEUES.loopMerge]: calls,
    [QUEUES.loopPropose]: { batchSize: 1 },
    [QUEUES.loopRun]: {},
    // One model call or one dream pass per job, one at a time, like loop-propose. memory-verify
    // looks every half second, like the chunk queue, so a write's check starts soon after it.
    [QUEUES.memoryVerify]: { batchSize: 1, pollingIntervalSeconds: 0.5 },
    [QUEUES.usageRollup]: {},
    [QUEUES.dreamTick]: {},
    [QUEUES.dreamFolder]: { batchSize: 1 },
    [QUEUES.qualityJudge]: {},
    [QUEUES.qualityRollup]: {},
    [QUEUES.erasure]: {},
    [QUEUES.digestEmail]: {},
    [QUEUES.chunkContext]: {},
    [QUEUES.loopSettle]: {},
    // One job at a time (its queue is exclusive): it paces itself and runs up to 10 minutes.
    [QUEUES.recompress]: { batchSize: 1 },
    [QUEUES.verifierCalibrate]: {},
    // One at a time: a delete holds its connection for minutes, and they are rare.
    [QUEUES.workspaceDelete]: { batchSize: 1 },
    // Cloud (DEV-20381). One move batch at a time (its queue is exclusive). loop-summarize is one
    // model call per job, read like loop-extract.
    [QUEUES.transcriptsSweep]: {},
    [QUEUES.transcriptsMove]: { batchSize: 1 },
    [QUEUES.transcriptExpire]: {},
    [QUEUES.loopSummarize]: calls,
    // One at a time (its queue is exclusive): a run counts page after page for up to 4 minutes.
    [QUEUES.memoryCounts]: { batchSize: 1 },
    // One at a time: a run reads each map folder's newest memories and tunes on them.
    [QUEUES.folderProfiles]: { batchSize: 1 },
    // Memory only (DEV-32585). A person waits for the first two (what they just said becomes a
    // memory, a new memory opens to the team), so they look every half second, like memory-verify.
    // access-apply works through old memories for up to four minutes a job. Four at once, and a
    // preview ends when a rule that is on waits for a place (activeRuleWaits), so four previews
    // never hold up a rule that was just switched on.
    // loop-source takes 20 at a time, like the chunk queue: one a fetch is 2 a second, and more
    // than that can arrive. Its job is a few short statements, and runBatch settles each on its own.
    [QUEUES.loopSource]: { batchSize: 20, pollingIntervalSeconds: 0.5 },
    [QUEUES.accessCheck]: { batchSize: 1, pollingIntervalSeconds: 0.5 },
    // An agent waits for this one. Four readers: while each waits for the model, the next message
    // still finds one that is free. The board's check has a queue of its own, so it takes none.
    // They fetch a fifth of a second after an insert, so a burst shares a job (PICKUP, pickup.ts).
    [QUEUES.messageCheck]: { batchSize: 1, pollingIntervalSeconds: 0.5, localConcurrency: 4 },
    [QUEUES.messageCheckBoard]: { batchSize: 1 },
    // A job works on the messages from before a rule for up to ten minutes, for hours in all. Two at once:
    // while one workspace has many, another one still has its turn.
    [QUEUES.messageCheckOlder]: { batchSize: 1, localConcurrency: 2 },
    [QUEUES.accessApply]: { batchSize: 1, localConcurrency: 4 },
    // The message board. Somebody waits for the paragraph on top, and one slow call holds one reader.
    [QUEUES.messageSummaryTick]: { batchSize: 1 },
    [QUEUES.messageSummary]: { batchSize: 1, pollingIntervalSeconds: 0.5, localConcurrency: 2 },
    // The minute's look at the wake webhooks. What a message needs at once does not wait for a queue:
    // the worker hears of it (wakes.ts).
    [QUEUES.messageWake]: { batchSize: 1 },
    [QUEUES.wordsSettle]: {},
  };
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * The error a failed job stores, and what is logged of it: the error's name, its SQLSTATE when it
 * has one, and the queue. Nothing from its message: a database error carries the query's
 * parameters there, decrypted text among them, and pg-boss keeps a failed job's error in
 * pgboss.job.output. The one exception is a 42501 in Postgres's own words, which name only the
 * table, function or policy that refused (pgRefusal): without it a missing grant cannot be found
 * from the log.
 */
export function safeError(error: unknown, queue: string): Error {
  const name = error instanceof Error ? error.name : 'Error';
  const code = pgErrorCode(error);
  const refusal = pgRefusal(error);
  const what =
    code && SQLSTATE.test(code) ? `SQLSTATE ${code}${refusal ? `: ${refusal}` : ''}` : '';
  return new Error(`${name}${what ? ` (${what})` : ''} in job ${queue}`);
}

/**
 * Runs one fetched batch, job by job, and settles each on its own: one that throws fails only
 * itself, and pg-boss retries it. Once pg-boss aborts the batch's signals (the batch ran past its
 * expiry, or the worker is stopping), the jobs not started yet are failed into retry untouched.
 * A handler with `batch` sees the payloads of the jobs that are to run first. A job it did the
 * work of before the signal (`done`) is answered completed, as a job that ran alone before the
 * signal is: only a job with work left is failed.
 */
export async function runBatch(
  deps: JobDeps,
  queue: string,
  handler: JobHandler,
  batch: Job<unknown>[],
): Promise<JobResult[]> {
  const results: JobResult[] = [];
  const handle =
    handler.batch?.(batch.filter((job) => !job.signal?.aborted).map((job) => job.data)) ?? handler;
  for (const job of batch) {
    if (job.signal?.aborted && !handle.done?.(job.data)) {
      results.push({ id: job.id, status: 'failed', output: new Error(`Stopped in job ${queue}`) });
      continue;
    }
    try {
      await handle(deps, job.data, job.signal, job.retryCount);
      results.push({ id: job.id, status: 'completed' });
    } catch (error) {
      const safe = safeError(error, queue);
      log.error('Job failed', { queue, error: safe.message });
      results.push({ id: job.id, status: 'failed', output: safe });
    }
  }
  return results;
}

/**
 * Runs one fetched batch as runBatch does, and for a reader that fetches again at once after a
 * full batch (burstWhenBatchFull) holds a full batch in which a job failed until its polling
 * interval is over, as pg-boss itself does after every batch of a reader that does not burst.
 * pg-boss goes by how many jobs a fetch brought, not by how they ended, so without this 20,000
 * jobs that failed at once (a payload the schema refuses, as after a rollback) were all in retry
 * within 14 seconds, and a fault of two minutes spent every attempt of a whole backlog: at the
 * old pace it is 40 jobs a second, 1,600 jobs for good (DEV-35560, measured 28 December 2026).
 * A batch whose jobs all completed is answered at once, so a healthy backlog keeps its pace. The
 * wait ends when the batch's signal aborts: its results are then answered as they are.
 */
export async function paced(
  options: WorkOptions,
  batch: Job<unknown>[],
  run: () => Promise<JobResult[]>,
): Promise<JobResult[]> {
  const started = Date.now();
  const results = await run();
  const full = batch.length >= (options.batchSize ?? 1);
  if (!options.burstWhenBatchFull || !full || results.every((one) => one.status === 'completed')) {
    return results;
  }
  // pg-boss's own interval when none is set: 2 seconds.
  const left = (options.pollingIntervalSeconds ?? 2) * 1000 - (Date.now() - started);
  const signal = batch[0]?.signal;
  if (left <= 0 || signal?.aborted) return results;
  await new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, left);
    signal?.addEventListener('abort', end, { once: true });
  });
  return results;
}

/** The batches that run now. */
const running = new Set<Promise<unknown>>();

/**
 * Waits for the batches that still run after the queue was stopped, `ms` at most. Stopping it gives a job
 * 30 seconds, aborts its signal and waits for nothing more, and a job may still have to put away what it
 * paid for (hideLast, packages/domain/src/access-rules/apply.ts), for which it needs the database.
 */
export async function batchesEnded(ms: number): Promise<void> {
  const timer = new AbortController();
  await Promise.race([
    Promise.allSettled(running),
    sleep(ms, undefined, { signal: timer.signal }).catch(() => {}),
  ]);
  timer.abort();
}

/**
 * Starts reading every queue with its handler. With JOB_PICKUP=notify, the default, a reader is
 * woken for its jobs (wakeReaders); with `poll`, pg-boss polls each queue at its interval
 * (workOptions), and no insert sends a NOTIFY.
 */
export async function startWorkers(
  boss: PgBoss,
  deps: JobDeps,
  handlers: Record<QueueName, JobHandler>,
): Promise<void> {
  const options = workOptions(deps.env);
  await setNotify(boss, deps.env.JOB_PICKUP);
  const wakes = deps.env.JOB_PICKUP === 'notify' ? wakeReaders(boss, options) : null;
  for (const [name, handle] of Object.entries(handlers) as [QueueName, JobHandler][]) {
    const read = { ...options[name], ...wakes?.reads(name), perJobResults: true as const };
    await boss.work(name, read, (batch) => {
      const ended = wakes?.took(name);
      const run = paced(options[name], batch, () => runBatch(deps, name, handle, batch)).finally(
        () => {
          running.delete(run);
          ended?.();
        },
      );
      running.add(run);
      return run;
    });
  }
  wakes?.start();
}
