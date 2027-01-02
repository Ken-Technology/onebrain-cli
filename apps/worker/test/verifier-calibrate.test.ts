// Task 132: the verifier-calibrate job parses its empty payload and calls calibrateVerifiers on the
// loop connection. The function is replaced here; packages/domain/test/verify/calibrate.test.ts
// covers what it does.
import { loadEnv, QUEUES } from '@onebrain/core';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps, getLoopDeps } from '../src/loop.ts';
import { stubDeps } from './helpers.ts';

const domain = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@onebrain/domain')>()),
  calibrateVerifiers: async (...args: unknown[]) => {
    domain.calls.push(args);
    return { measured: [], fresh: [], skipped: [] };
  },
}));

// Nothing connects: a pool opens its first connection on its first query.
const withLoop = () => ({
  ...stubDeps(),
  env: loadEnv({
    DATABASE_LOOP_URL: 'postgres://onebrain_loop:unused@localhost:1/unused',
    EMBEDDINGS: 'fake',
  }),
});
const handle = jobs[QUEUES.verifierCalibrate];

beforeEach(() => {
  domain.calls.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => closeLoopDeps());

it('refuses a payload with anything in it, before it does anything', async () => {
  await expect(handle(withLoop(), { endpoint: 'fake' })).rejects.toThrow(/unrecognized key/i);
  await expect(handle(withLoop(), null)).rejects.toThrow(/expected object/i);
  expect(domain.calls).toEqual([]);
});

it('returns at once on a server without DATABASE_LOOP_URL', async () => {
  await expect(handle(stubDeps(), {})).resolves.toBeUndefined();
  expect(domain.calls).toEqual([]);
});

it('calls calibrateVerifiers with the loop connection', async () => {
  const deps = withLoop();
  await handle(deps, {});
  expect(domain.calls).toHaveLength(1);
  const [loop] = domain.calls[0] as [ReturnType<typeof getLoopDeps>];
  expect(loop?.db).not.toBe(deps.db);
  expect(loop?.db).toBe(getLoopDeps(deps)?.db);
});
