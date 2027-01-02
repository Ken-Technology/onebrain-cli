import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { BadAnswer, LoopWait } from '@onebrain/domain';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { handle as retired } from '../src/jobs/retired.ts';
import { closeLoopDeps, getLoopDeps } from '../src/loop.ts';
import { workOptions } from '../src/work.ts';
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
    loopTick: record('loopTick', { workspaces: 0, failed: 0, counts: {} }),
    runBatches: record('runBatches', { submitted: 0, applied: 0 }),
    runExtraction: record('runExtraction'),
    mergeExtraction: record('mergeExtraction'),
    runLoopJob: record('runLoopJob'),
    settleEverywhere: record('settleEverywhere', { workspaces: 0, failed: 0 }),
  };
});

const W = randomUUID();
const ID = randomUUID();
const extraction = { workspaceId: W, extractionId: ID };
const cases: [queue: keyof typeof jobs, fn: string, payload: unknown][] = [
  [QUEUES.loopTick, 'loopTick', {}],
  [QUEUES.loopBatch, 'runBatches', {}],
  [QUEUES.loopExtract, 'runExtraction', extraction],
  [QUEUES.loopMerge, 'mergeExtraction', extraction],
  [QUEUES.loopRun, 'runLoopJob', { workspaceId: W, sourcesSince: '2026-11-01' }],
  [QUEUES.loopSettle, 'settleEverywhere', {}],
];
// Nothing connects: a pool opens its first connection on its first query.
const withLoop = () => ({
  ...stubDeps(),
  env: loadEnv({
    DATABASE_LOOP_URL: 'postgres://onebrain_loop:unused@localhost:1/unused',
    EMBEDDINGS: 'fake',
  }),
});

beforeEach(() => {
  domain.calls.length = 0;
  domain.fail = null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => closeLoopDeps());

it('returns at once on a server without DATABASE_LOOP_URL, and calls nothing', async () => {
  for (const [queue, , payload] of cases) {
    await expect(jobs[queue](stubDeps(), payload)).resolves.toBeUndefined();
  }
  expect(domain.calls).toEqual([]);
  expect(getLoopDeps(stubDeps())).toBeNull();
});

it('refuses a payload with anything but ids, before it does anything', async () => {
  const bad: [keyof typeof jobs, unknown][] = [
    [QUEUES.loopTick, { workspaceId: W }],
    [QUEUES.loopExtract, { ...extraction, text: 'x' }],
    [QUEUES.loopMerge, { workspaceId: W }],
    [QUEUES.loopRun, { workspaceId: W, sourcesSince: 'yesterday' }],
    [QUEUES.loopSettle, { workspaceId: W }],
  ];
  for (const [queue, payload] of bad)
    await expect(jobs[queue](withLoop(), payload)).rejects.toThrow();
  expect(domain.calls).toEqual([]);
});

it('calls its one domain function with the loop connection and the parsed payload', async () => {
  const deps = withLoop();
  for (const [queue, fn, payload] of cases) {
    await jobs[queue](deps, payload);
    const [name, loop, job] = domain.calls.at(-1) as [
      string,
      ReturnType<typeof getLoopDeps>,
      unknown,
    ];
    expect(name).toBe(fn);
    expect(loop?.db).not.toBe(deps.db);
    expect(loop?.db).toBe(getLoopDeps(deps)?.db); // one pool per DATABASE_LOOP_URL
    expect(loop?.queue).toBe(deps.queue); // jobs go through the worker's queue
    expect(job).toEqual(Object.keys(payload as object).length > 0 ? payload : undefined);
  }
  expect(domain.calls).toHaveLength(6);
});

it('ends a draft job that still waits, and drafts nothing (DEV-32643)', async () => {
  expect(jobs[QUEUES.loopPropose]).toBe(retired);
  const draft = { workspaceId: W, kind: 'edit', nodeId: ID, privateTo: null, memoryIds: [ID] };
  await expect(jobs[QUEUES.loopPropose](withLoop(), draft)).resolves.toBeUndefined();
  expect(domain.calls).toEqual([]);
});

it('completes a job that waits, and fails one that meets anything else', async () => {
  const deps = withLoop();
  for (const [queue, , payload] of cases) {
    domain.fail = new LoopWait('cap');
    await expect(jobs[queue](deps, payload)).resolves.toBeUndefined();
    domain.fail = new BadAnswer('wrong_shape');
    await expect(jobs[queue](deps, payload)).rejects.toBeInstanceOf(BadAnswer);
  }
});

it('builds the embedder of a workspace and a provider with the call timeout', () => {
  const loop = getLoopDeps(withLoop());
  expect(typeof loop?.embedder).toBe('function');
  expect(typeof loop?.provider).toBe('function');
  expect(loop?.now()).toBeInstanceOf(Date);
});

it('reads the three queues that hold a model call one job at a time until LOOP_CONCURRENCY is set', () => {
  const options = workOptions(loadEnv({}));
  expect(options[QUEUES.loopExtract]).toEqual({ batchSize: 1, localConcurrency: 1 });
  expect(options[QUEUES.loopMerge]).toEqual({ batchSize: 1, localConcurrency: 1 });
  expect(options[QUEUES.loopPropose]).toEqual({ batchSize: 1 });
  expect(options[QUEUES.loopTick]).toEqual({});
});

it('gives extract and merge LOOP_CONCURRENCY readers of one job each, and propose still one', () => {
  const options = workOptions(loadEnv({ LOOP_CONCURRENCY: '16' }));
  expect(options[QUEUES.loopExtract]).toEqual({ batchSize: 1, localConcurrency: 16 });
  expect(options[QUEUES.loopMerge]).toEqual({ batchSize: 1, localConcurrency: 16 });
  expect(options[QUEUES.loopPropose]).toEqual({ batchSize: 1 });
  expect(options[QUEUES.chunk]).toEqual(workOptions(loadEnv({}))[QUEUES.chunk]);
});

it('refuses a LOOP_CONCURRENCY that is no whole number from 1 to 64', () => {
  for (const value of ['0', '65', '2.5', 'many']) {
    expect(() => loadEnv({ LOOP_CONCURRENCY: value })).toThrow(/LOOP_CONCURRENCY/);
  }
});
