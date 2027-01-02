import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { LoopWait } from '@onebrain/domain';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { stubDeps } from './helpers.ts';

const domain = vi.hoisted(() => ({ calls: [] as unknown[][], fail: null as unknown }));
vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@onebrain/domain')>()),
  summarizeSource: async (...args: unknown[]) => {
    domain.calls.push(args);
    if (domain.fail) throw domain.fail;
  },
}));

const job = { workspaceId: randomUUID(), sourceId: randomUUID() };
const handle = jobs[QUEUES.loopSummarize];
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

it('returns at once on a server without DATABASE_LOOP_URL', async () => {
  await expect(handle(stubDeps(), job)).resolves.toBeUndefined();
  expect(domain.calls).toEqual([]);
});

it('refuses a payload with anything but the two ids', async () => {
  await expect(handle(withLoop(), { ...job, text: 'x' })).rejects.toThrow();
  await expect(handle(withLoop(), { workspaceId: job.workspaceId })).rejects.toThrow();
  expect(domain.calls).toEqual([]);
});

it('summarizes the one source the payload names', async () => {
  await handle(withLoop(), job);
  expect(domain.calls).toHaveLength(1);
  expect(domain.calls[0]?.[1]).toEqual(job);
});

it('completes on a wait and throws anything else', async () => {
  domain.fail = new LoopWait('cap');
  await expect(handle(withLoop(), job)).resolves.toBeUndefined();
  domain.fail = new Error('boom');
  await expect(handle(withLoop(), job)).rejects.toThrow('boom');
});
