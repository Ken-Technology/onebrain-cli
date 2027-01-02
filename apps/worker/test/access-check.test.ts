// DEV-32615: the access-check job, from the payload the queue holds to the domain's one call.
import { randomUUID } from 'node:crypto';
import { accessCheckKey, loadEnv, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import type { LoopDeps } from '@onebrain/domain';
import { afterEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.accessCheck];

const checked = vi.hoisted(() => ({ calls: [] as unknown[][], fails: null as Error | null }));
vi.mock('@onebrain/domain', async (original) => ({
  ...(await original<typeof import('@onebrain/domain')>()),
  checkMemoryAccess: async (deps: LoopDeps, ...ids: string[]) => {
    checked.calls.push([deps.env.DATABASE_LOOP_URL, ...ids]);
    if (checked.fails) throw checked.fails;
    return { decided: 0, waiting: true };
  },
}));

afterEach(async () => {
  checked.calls = [];
  checked.fails = null;
  await closeLoopDeps();
});

const url = 'postgres://onebrain_loop@127.0.0.1:9/none'; // never connected to: the check is a stub
const withLoop = () => ({ ...stubDeps(), env: { ...loadEnv({}), DATABASE_LOOP_URL: url } });
const payload = () => ({ workspaceId: randomUUID(), memoryId: randomUUID() });

it('checks the memory the payload names, and completes also when it waits', async () => {
  const job = payload();
  await expect(jobs[QUEUES.accessCheck](withLoop(), job)).resolves.toBeUndefined();
  expect(checked.calls).toEqual([[url, job.workspaceId, job.memoryId]]);
});

it('refuses any other payload, and does nothing on a server without the loop', async () => {
  await expect(handle(withLoop(), { ...payload(), text: 'Bo earns 90k' })).rejects.toThrow();
  await handle(stubDeps(), payload());
  expect(checked.calls).toEqual([]);
});

it('fails into the queue retry on a real error', async () => {
  checked.fails = new Error('no database');
  await expect(handle(withLoop(), payload())).rejects.toThrow('no database');
});

it('waits once per memory: a short queue, keyed by its id', () => {
  const job = payload();
  expect(QUEUE_POLICIES[QUEUES.accessCheck]).toBe('short');
  expect(accessCheckKey(job)).toBe(job.memoryId);
});
