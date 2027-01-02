// The worker's job loop on a real pg-boss: batches, priority, per-job failure, and what a failed
// job stores.
import { randomUUID } from 'node:crypto';
import {
  createQueue,
  type Job,
  type JobResult,
  loadEnv,
  type PgBoss,
  QUEUES,
  type QueueName,
} from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { enqueueChunk, LocalKeyStore } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  batchesEnded,
  type JobDeps,
  type JobHandler,
  paced,
  runBatch,
  startWorkers,
  workOptions,
} from '../src/work.ts';

let database: TestDatabase;
let admin: Db;
let sender: PgBoss;
const running: PgBoss[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  sender = createQueue(database.appUrl); // as the API sends
  sender.on('error', () => {});
  await sender.start();
});
afterEach(async () => {
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  await admin.execute(sql`delete from pgboss.job`);
});
afterAll(async () => {
  await sender?.stop({ graceful: false });
  await database?.drop();
});

const none: JobHandler = async () => {};
/**
 * A worker reading every queue, or only the chunk queue, with `chunk` as the chunk handler, and
 * `settings` over its env.
 */
async function work(
  chunk: JobHandler,
  settings: Record<string, string> = {},
  onlyChunk = false,
): Promise<void> {
  const boss = createQueue(database.workerUrl, 'worker');
  boss.on('error', () => {});
  await boss.start();
  running.push(boss);
  const deps: JobDeps = {
    db: database.connect('worker'),
    keys: new LocalKeyStore('/unused'),
    env: loadEnv({ EMBEDDINGS: 'fake', ...settings }),
    queue: boss,
  };
  const handlers = {
    ...(onlyChunk ? {} : Object.fromEntries(Object.values(QUEUES).map((name) => [name, none]))),
    [QUEUES.chunk]: chunk,
  } as Record<QueueName, JobHandler>;
  await startWorkers(boss, deps, handlers);
}
const memoryJob = () => ({
  workspaceId: randomUUID(),
  ownerKind: 'memory' as const,
  ownerId: randomUUID(),
});
type Row = { id: string; owner: string; state: string; output: unknown };
const jobs = async () =>
  (
    await admin.execute<Row>(sql`
      select id, data->>'ownerId' as owner, state, output from pgboss.job
      where name = ${QUEUES.chunk} order by created_on, id`)
  ).map((row) => ({ ...row }));
async function until(done: (rows: Row[]) => boolean): Promise<Row[]> {
  for (let waited = 0; waited < 20_000; waited += 100) {
    const rows = await jobs();
    if (done(rows)) return rows;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The jobs never settled');
}

it('takes an ordinary chunk job in the first batch, ahead of 30 waiting imports', async () => {
  for (let i = 0; i < 30; i++) await enqueueChunk({ queue: sender }, memoryJob(), { bulk: true });
  const ordinary = memoryJob();
  await enqueueChunk({ queue: sender }, ordinary);
  const order: string[] = [];
  await work(async (_deps, payload) => {
    order.push((payload as { ownerId: string }).ownerId);
  });
  await until((rows) => rows.every((row) => row.state === 'completed'));
  expect(order).toHaveLength(31);
  expect(order.slice(0, 20)).toContain(ordinary.ownerId); // a batch's rows come back in no set order
});

it('fails only the job that throws, and completes the rest of its batch', async () => {
  const [first, bad, last] = [memoryJob(), memoryJob(), memoryJob()];
  for (const job of [first, bad, last]) await enqueueChunk({ queue: sender }, job);
  await work(async (_deps, payload) => {
    if ((payload as { ownerId: string }).ownerId === bad.ownerId) throw new Error('boom');
  });
  const rows = await until((all) =>
    all.every((row) => row.state !== 'created' && row.state !== 'active'),
  );
  expect(rows.map((row) => [row.owner, row.state])).toEqual([
    [first.ownerId, 'completed'],
    [bad.ownerId, 'retry'],
    [last.ownerId, 'completed'],
  ]);
});

it('gives a handler with batch the payloads of each fetch before the first job runs, and settles each job on its own', async () => {
  const [first, bad, last] = [memoryJob(), memoryJob(), memoryJob()];
  for (const job of [first, bad, last]) await enqueueChunk({ queue: sender }, job);
  const seen: string[][] = [];
  const alone: JobHandler = async () => {
    throw new Error('a job of a batch went to the handler itself');
  };
  alone.batch = (payloads) => {
    const owners = payloads.map((payload) => (payload as { ownerId: string }).ownerId);
    seen.push(owners);
    return async (_deps, payload) => {
      if ((payload as { ownerId: string }).ownerId === bad.ownerId) throw new Error('boom');
    };
  };
  await work(alone);
  const rows = await until((all) =>
    all.every((row) => row.state !== 'created' && row.state !== 'active'),
  );
  expect(seen).toHaveLength(1);
  expect([...(seen[0] ?? [])].sort()).toEqual([first, bad, last].map((job) => job.ownerId).sort());
  expect(rows.map((row) => [row.owner, row.state])).toEqual([
    [first.ownerId, 'completed'],
    [bad.ownerId, 'retry'],
    [last.ownerId, 'completed'],
  ]);
});

// DEV-35560: a batch handler may have done a later job's work when the stop comes (a set of chunk
// jobs). That job is done, so it is answered completed; the ones with work left are not started.
it('after a stop completes the jobs their batch handler already did, and fails the rest unstarted', async () => {
  const stop = new AbortController();
  const payloads = [memoryJob(), memoryJob(), memoryJob(), memoryJob()];
  const batch = payloads.map((data, i) => ({
    id: `job-${i}`,
    data,
    signal: stop.signal,
  })) as unknown as Job<unknown>[];
  const ran: unknown[] = [];
  const handler: JobHandler = async () => {
    throw new Error('a job of a batch went to the handler itself');
  };
  handler.batch = () => {
    const done = new Set<unknown>();
    const one: JobHandler = async (_deps, payload) => {
      ran.push(payload);
      // The first call does its own job and the third, as a set would, and then the stop comes.
      if (payload === payloads[0]) {
        done.add(payloads[0]).add(payloads[2]);
        stop.abort();
      }
    };
    one.done = (payload) => done.has(payload);
    return one;
  };
  const results = await runBatch({} as JobDeps, QUEUES.chunk, handler, batch);
  expect(results.map((result) => [result.id, result.status])).toEqual([
    ['job-0', 'completed'],
    ['job-1', 'failed'],
    ['job-2', 'completed'],
    ['job-3', 'failed'],
  ]);
  expect(String((results[1] as { output?: unknown }).output)).toBe('Error: Stopped in job chunk');
  // The two with work left never reached the handler.
  expect(ran).toEqual([payloads[0], payloads[2]]);
});

// pg-boss aborts one job's signal when its claim is gone, and every signal of a batch that ran past
// its expiry before runBatch came to it. Such a job is not the batch handler's to work: given it, a
// set would do its work and answer it completed, where it is failed into its retry untouched.
it('keeps a job that was stopped before its batch began from the batch handler, and fails it untouched', async () => {
  const live = new AbortController().signal;
  const payloads = [memoryJob(), memoryJob(), memoryJob()];
  const batch = payloads.map((data, i) => ({
    id: `job-${i}`,
    data,
    signal: i === 1 ? AbortSignal.abort() : live,
  })) as unknown as Job<unknown>[];
  const given: unknown[][] = [];
  const ran: unknown[] = [];
  const handler: JobHandler = async () => {
    throw new Error('a job of a batch went to the handler itself');
  };
  handler.batch = (all) => {
    given.push(all);
    // As a set does: it has done the work of every job it was given.
    const done = new Set(all);
    const one: JobHandler = async (_deps, payload) => {
      ran.push(payload);
    };
    one.done = (payload) => done.has(payload);
    return one;
  };
  const results = await runBatch({} as JobDeps, QUEUES.chunk, handler, batch);
  expect(given).toEqual([[payloads[0], payloads[2]]]);
  expect(results.map((result) => [result.id, result.status])).toEqual([
    ['job-0', 'completed'],
    ['job-1', 'failed'],
    ['job-2', 'completed'],
  ]);
  expect(ran).toEqual([payloads[0], payloads[2]]);
});

it('stores and logs no part of a failed job error message, only its name, SQLSTATE and queue', async () => {
  const marker = `secret-${randomUUID()}`;
  const logged: string[] = [];
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  try {
    await enqueueChunk({ queue: sender }, memoryJob());
    await work(async () => {
      // The shape of a Drizzle error over a postgres.js one: the query's parameters in the message.
      const cause = Object.assign(new Error(`duplicate key: (text)=(${marker})`), {
        code: '23505',
        detail: marker,
      });
      throw Object.assign(new Error(`Failed query: insert ... params: ${marker}`), {
        name: 'DrizzleQueryError',
        cause,
        params: [marker],
      });
    });
    const [row] = await until((rows) => rows.every((r) => r.state === 'retry'));
    const output = JSON.stringify(row?.output);
    expect(output).not.toContain(marker);
    expect(output).toContain('DrizzleQueryError (SQLSTATE 23505) in job chunk');
    expect(logged.join('\n')).not.toContain(marker);
    expect(logged.join('\n')).toContain('SQLSTATE 23505');
  } finally {
    vi.restoreAllMocks();
  }
});

// Task 38 (DEV-20381): the search rebuild's pace after a restore.
it('reads the chunk queue as before while CHUNK_CONCURRENCY is unset or 1', () => {
  const before = { batchSize: 20, pollingIntervalSeconds: 0.5, burstWhenBatchFull: true };
  for (const settings of [{}, { CHUNK_CONCURRENCY: '' }, { CHUNK_CONCURRENCY: '1' }]) {
    const chunk = workOptions(loadEnv(settings))[QUEUES.chunk];
    expect(JSON.stringify(chunk)).toBe(JSON.stringify(before));
  }
});

// DEV-35560: the way back that needs no deploy. These are the options from before it, to the letter.
it('reads the chunk queue as before DEV-35560 with CHUNK_SETS false, and changes no other queue', () => {
  const off = workOptions(loadEnv({ CHUNK_SETS: 'false' }));
  expect(JSON.stringify(off[QUEUES.chunk])).toBe(
    JSON.stringify({ batchSize: 20, pollingIntervalSeconds: 0.5 }),
  );
  expect(
    workOptions(loadEnv({ CHUNK_SETS: 'false', CHUNK_CONCURRENCY: '6' }))[QUEUES.chunk],
  ).toStrictEqual({ batchSize: 20, pollingIntervalSeconds: 0.5, localConcurrency: 6 });
  const others = (all: typeof off) => Object.entries(all).filter(([name]) => name !== QUEUES.chunk);
  expect(others(off)).toStrictEqual(others(workOptions(loadEnv({}))));
  // Only the chunk queue fetches again at once after a full batch.
  for (const [name, options] of others(workOptions(loadEnv({})))) {
    expect(options, name).not.toHaveProperty('burstWhenBatchFull');
  }
});

// pg-boss waits out the half second after a batch that took less: no two batches of a reader began
// less than half a second apart, whatever a batch took. After a full batch whose jobs all completed
// it now fetches at once, and after one in which a job failed the worker holds the batch for the
// half second itself (paced). Nothing here is measured, so a slow runner changes nothing: the
// clock is the test's, the time stands still and no timer fires until the test moves it. A reader
// that waits is seen asking the clock for its half second, and its next batch comes when the
// clock is moved past it and not 1 ms before; a reader that fetches at once brings its next batch
// while the clock stands still.
it.each([
  // pg-boss's own wait, so with JOB_PICKUP=poll. With notify the reader asks pg-boss for no half
  // second: the look wakes it once each half second (queue-wake.test.ts holds that pace).
  [
    'waits out the half second between two batches with CHUNK_SETS false',
    { CHUNK_SETS: 'false', JOB_PICKUP: 'poll' },
  ],
  ['fetches the next full batch at once when every job of the last completed', {}],
  ['waits out the half second after a full batch in which a job failed', { failing: 'yes' }],
] as [string, Record<string, string>][])('%s', async (name, { failing, ...settings }) => {
  for (let i = 0; i < 40; i++) await enqueueChunk({ queue: sender }, memoryJob(), { bulk: true });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const held = globalThis.setTimeout;
  let batches = 0;
  let nextCame = () => {};
  let waitAsked = () => {};
  const next = new Promise<'next batch'>((resolve) => {
    nextCame = () => resolve('next batch');
  });
  const wait = new Promise<'half second'>((resolve) => {
    waitAsked = () => resolve('half second');
  });
  // The reader is the only one here that asks for 500 ms: pg-boss between two fetches, or paced.
  const asked = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (batches === 1 && args[1] === 500) waitAsked();
    return held(...args);
  }) as typeof setTimeout);
  try {
    const handler: JobHandler = async () => {};
    handler.batch = () => {
      batches += 1;
      if (batches === 2) nextCame();
      return async () => {
        if (failing) throw new Error('boom');
      };
    };
    await work(handler, settings, true);
    // Whichever the reader does first after its first batch of 20.
    const first = await Promise.race([next, wait]);
    if (name.startsWith('fetches')) {
      expect(first).toBe('next batch');
      return;
    }
    expect(first).toBe('half second');
    vi.advanceTimersByTime(499);
    // Time for a reader that waited less to fetch: each of these is a round trip to the database.
    for (let i = 0; i < 5; i++) await jobs();
    expect(batches).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await next).toBe('next batch');
  } finally {
    asked.mockRestore();
    vi.useRealTimers();
  }
});

// paced by itself, on the test's clock: which batches it holds, and until when.
it('holds only a full batch in which a job failed, until half a second after it began', async () => {
  const burst = workOptions(loadEnv({}))[QUEUES.chunk];
  const batchOf = (count: number, signal?: AbortSignal) =>
    Array.from({ length: count }, (_, i) => ({ id: `job-${i}`, data: {}, signal })) as Job[];
  const ended =
    (batch: Job[], failed: number, tookMs = 0) =>
    async () => {
      if (tookMs) await new Promise((resolve) => setTimeout(resolve, tookMs));
      return batch.map(({ id }, i) =>
        i < failed
          ? { id, status: 'failed', output: new Error('boom') }
          : { id, status: 'completed' },
      ) as JobResult[];
    };
  vi.useFakeTimers();
  try {
    /** Whether `run` has answered once the clock has moved `ms` on. */
    const answeredIn = async (run: Promise<JobResult[]>, ms: number[]) => {
      let answered = false;
      void run.then(() => {
        answered = true;
      });
      const seen: boolean[] = [];
      for (const more of ms) {
        await vi.advanceTimersByTimeAsync(more);
        seen.push(answered);
      }
      return seen;
    };
    const full = batchOf(20);
    // One job of 20 failed, and the batch took 120 ms: answered 500 ms after it began, not before.
    expect(await answeredIn(paced(burst, full, ended(full, 1, 120)), [120, 379, 1])).toEqual([
      false,
      false,
      true,
    ]);
    // Every job completed: at once, which is what a healthy backlog's pace stands on.
    expect(await answeredIn(paced(burst, full, ended(full, 0)), [0])).toEqual([true]);
    // Fewer than 20: pg-boss waits by itself after a fetch that came back short.
    const short = batchOf(19);
    expect(await answeredIn(paced(burst, short, ended(short, 19)), [0])).toEqual([true]);
    // With CHUNK_SETS false pg-boss waits after every batch, so nothing is held here.
    const before = workOptions(loadEnv({ CHUNK_SETS: 'false' }))[QUEUES.chunk];
    expect(await answeredIn(paced(before, full, ended(full, 20)), [0])).toEqual([true]);
    // A batch that took longer than the half second has waited already.
    expect(await answeredIn(paced(burst, full, ended(full, 20, 600)), [599, 1])).toEqual([
      false,
      true,
    ]);
    // A stop ends the wait, and its results are answered as they are.
    const stop = new AbortController();
    const stopped = batchOf(20, stop.signal);
    const run = paced(burst, stopped, ended(stopped, 20));
    expect(await answeredIn(run, [100])).toEqual([false]);
    stop.abort();
    expect((await run).map((result) => result.status)).toEqual(Array(20).fill('failed'));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('gives the chunk queue CHUNK_CONCURRENCY readers of 20 jobs each, and no other queue more', () => {
  const options = workOptions(loadEnv({ CHUNK_CONCURRENCY: '6' }));
  expect(options[QUEUES.chunk]).toStrictEqual({
    batchSize: 20,
    pollingIntervalSeconds: 0.5,
    burstWhenBatchFull: true,
    localConcurrency: 6,
  });
  const others = (all: typeof options) =>
    Object.entries(all).filter(([name]) => name !== QUEUES.chunk);
  expect(others(options)).toStrictEqual(others(workOptions(loadEnv({}))));
});

it('runs two batches of chunk jobs at once with CHUNK_CONCURRENCY 2, and one without', async () => {
  const peaks: number[] = [];
  for (const settings of [{ CHUNK_CONCURRENCY: '2' }, {}] as Record<string, string>[]) {
    // 40 jobs: two readers take 20 each.
    for (let i = 0; i < 40; i++) await enqueueChunk({ queue: sender }, memoryJob(), { bulk: true });
    let busy = 0;
    let peak = 0;
    await work(async () => {
      busy += 1;
      peak = Math.max(peak, busy);
      await new Promise((resolve) => setTimeout(resolve, 50));
      busy -= 1;
    }, settings);
    await until((rows) => rows.length === 40 && rows.every((row) => row.state === 'completed'));
    peaks.push(peak);
    for (const boss of running.splice(0)) await boss.stop({ graceful: false });
    await admin.execute(sql`delete from pgboss.job`);
  }
  expect(peaks).toEqual([2, 1]);
});

it('waits for a job that was told to stop, and not for one that never ends', async () => {
  let ended = false;
  let end = () => {};
  const held = new Promise<void>((done) => {
    end = done;
  });
  await enqueueChunk({ queue: sender }, memoryJob());
  let started = false;
  await work(async (_deps, _payload, signal) => {
    started = true;
    await new Promise((stopped) => signal?.addEventListener('abort', stopped, { once: true }));
    await held;
    ended = true;
  });
  await until(() => started);
  // As index.ts stops it, without the 30 seconds a job has before its signal aborts.
  await running.pop()?.stop({ graceful: false });
  await batchesEnded(200);
  expect(ended).toBe(false);
  setTimeout(end, 200);
  await batchesEnded(10_000);
  expect(ended).toBe(true);
});
