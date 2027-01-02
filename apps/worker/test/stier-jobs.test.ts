// The six S-tier jobs that still run: each parses its payload and calls its one domain function. The
// functions are replaced here, so this file stays true after their tasks fill them. The three that
// were retired are in retired-jobs.test.ts.
import { randomUUID } from 'node:crypto';
import { type Job, loadEnv, QUEUE_OPTIONS, QUEUES } from '@onebrain/core';
import { BadAnswer, DREAM_STEPS, LoopWait } from '@onebrain/domain';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps, getLoopDeps } from '../src/loop.ts';
import { runBatch, workOptions } from '../src/work.ts';
import { stubDeps } from './helpers.ts';

// The one domain function behind each handler, recorded. `fail` makes the next call throw.
const domain = vi.hoisted(() => ({ calls: [] as unknown[][], fail: null as unknown }));
vi.mock('@onebrain/domain', async (importOriginal) => {
  const record =
    (name: string, result: unknown = undefined) =>
    async (...args: unknown[]) => {
      domain.calls.push([name, ...args]);
      if (domain.fail) throw domain.fail;
      return result;
    };
  return {
    ...(await importOriginal<typeof import('@onebrain/domain')>()),
    verifyMemory: record('verifyMemory'),
    dreamTick: record('dreamTick', { queued: 0 }),
    runDream: record('runDream'),
    rollupUsage: record('rollupUsage', { workspaces: 0, events: 0 }),
    runErasure: record('runErasure'),
    backfillContext: record('backfillContext', { owners: 0 }),
  };
});

const W = randomUUID();
const ID = randomUUID();
type Case = [queue: keyof typeof jobs, fn: string, payload: Record<string, unknown>];
// On the loop connection: they write memories, improvements or file versions, or call a model.
const onLoop: Case[] = [
  [QUEUES.memoryVerify, 'verifyMemory', { workspaceId: W, memoryId: ID }],
  [QUEUES.dreamTick, 'dreamTick', {}],
  [QUEUES.dreamFolder, 'runDream', { workspaceId: W, runId: ID }],
];
// On the worker's own connection.
const onWorker: Case[] = [
  [QUEUES.usageRollup, 'rollupUsage', {}],
  [QUEUES.erasure, 'runErasure', { workspaceId: W, erasureId: ID }],
  [QUEUES.chunkContext, 'backfillContext', {}],
];
// Nothing connects: a pool opens its first connection on its first query.
const withLoop = () => ({
  ...stubDeps(),
  env: loadEnv({
    DATABASE_LOOP_URL: 'postgres://onebrain_loop:unused@localhost:1/unused',
    EMBEDDINGS: 'fake',
  }),
});
const parsed = (payload: Record<string, unknown>) =>
  Object.keys(payload).length > 0 ? payload : undefined;

beforeEach(() => {
  domain.calls.length = 0;
  domain.fail = null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => closeLoopDeps());

it('refuses a payload with anything but ids, before it does anything', async () => {
  for (const [queue, , payload] of [...onLoop, ...onWorker]) {
    await expect(jobs[queue](withLoop(), { ...payload, text: 'x' })).rejects.toThrow(
      /unrecognized key/i,
    );
    await expect(jobs[queue](withLoop(), null)).rejects.toThrow(/expected object/i);
  }
  expect(domain.calls).toEqual([]);
});

it('returns at once on a server without DATABASE_LOOP_URL, for the three jobs of the loop connection', async () => {
  for (const [queue, , payload] of onLoop) {
    await expect(jobs[queue](stubDeps(), payload)).resolves.toBeUndefined();
  }
  expect(domain.calls).toEqual([]);
});

it('calls its one domain function with the loop connection and the parsed payload', async () => {
  const deps = withLoop();
  for (const [queue, fn, payload] of onLoop) {
    await jobs[queue](deps, payload);
    const [name, loop, job] = domain.calls.at(-1) as [
      string,
      ReturnType<typeof getLoopDeps>,
      unknown,
    ];
    expect(name).toBe(fn);
    expect(loop?.db).not.toBe(deps.db);
    expect(loop?.db).toBe(getLoopDeps(deps)?.db);
    expect(job).toEqual(parsed(payload));
  }
  expect(domain.calls).toHaveLength(3);
});

it('calls its one domain function with the worker connection and the parsed payload', async () => {
  const deps = stubDeps();
  for (const [queue, fn, payload] of onWorker) {
    await jobs[queue](deps, payload);
    const [name, given, job] = domain.calls.at(-1) as [string, { db: unknown }, unknown];
    expect(name).toBe(fn);
    expect(given.db).toBe(deps.db);
    expect(job).toEqual(parsed(payload));
  }
  expect(domain.calls).toHaveLength(3);
});

it("gives the dream pass the job's signal, so a cancelled job stops it", async () => {
  const cancel = new AbortController();
  await jobs[QUEUES.dreamFolder](withLoop(), { workspaceId: W, runId: ID }, cancel.signal);
  const [name, , , steps, signal] = domain.calls.at(-1) as unknown[];
  expect(name).toBe('runDream');
  expect(steps).toBe(DREAM_STEPS);
  expect(signal).toBe(cancel.signal);
});

it('completes a loop job that waits, and fails any job that meets anything else', async () => {
  const deps = withLoop();
  for (const [queue, , payload] of onLoop) {
    domain.fail = new LoopWait('cap');
    await expect(jobs[queue](deps, payload)).resolves.toBeUndefined();
  }
  for (const [queue, , payload] of [...onLoop, ...onWorker]) {
    domain.fail = new BadAnswer('wrong_shape');
    await expect(jobs[queue](deps, payload)).rejects.toBeInstanceOf(BadAnswer);
  }
});

it('reads memory-verify and dream-folder one job at a time, and the rest as the default', () => {
  const options = workOptions(loadEnv({ LOOP_CONCURRENCY: '16' }));
  // memory-verify looks every half second, like the chunk queue, not pg-boss's 2 seconds.
  expect(options[QUEUES.memoryVerify]).toEqual({ batchSize: 1, pollingIntervalSeconds: 0.5 });
  expect(options[QUEUES.dreamFolder]).toEqual({ batchSize: 1 });
  for (const queue of [
    QUEUES.usageRollup,
    QUEUES.dreamTick,
    QUEUES.qualityJudge,
    QUEUES.qualityRollup,
    QUEUES.erasure,
    QUEUES.digestEmail,
    QUEUES.chunkContext,
  ]) {
    expect(options[queue]).toEqual({});
  }
});

it('hands each job its retry count, and tells runErasure its signal and whether this is its last attempt', async () => {
  const seen: (number | undefined)[] = [];
  const signal = new AbortController().signal;
  const batch = [0, 2].map((retryCount) => ({
    id: randomUUID(),
    data: {},
    signal,
    retryCount,
  })) as unknown as Job<unknown>[];
  await runBatch(
    stubDeps(),
    QUEUES.erasure,
    async (_deps, _payload, _signal, retryCount) => {
      seen.push(retryCount);
    },
    batch,
  );
  expect(seen).toEqual([0, 2]);

  const deps = stubDeps();
  const payload = { workspaceId: W, erasureId: ID };
  const limit = QUEUE_OPTIONS[QUEUES.erasure].retryLimit;
  for (const [retryCount, last] of [
    [undefined, false],
    [limit - 1, false],
    [limit, true],
  ] as const) {
    await jobs[QUEUES.erasure](deps, payload, signal, retryCount);
    expect(domain.calls.at(-1)?.[3]).toEqual({ signal, last });
  }
});
