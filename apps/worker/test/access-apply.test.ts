// DEV-32619: the access-apply job, from the payload the queue holds to the domain's one call, and on
// in a new job when there was more to do than one has time for. After it the jobs of a team agent whose
// words are from before the newest rule are due once (DEV-34938).
import { randomUUID } from 'node:crypto';
import { accessApplyKey, loadEnv, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import type { ApplyOutcome, LoopDeps } from '@onebrain/domain';
import { afterEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.accessApply];

const applied = vi.hoisted(() => ({
  calls: [] as unknown[][],
  outcome: 'done' as ApplyOutcome,
  fails: null as Error | null,
  renewed: [] as string[],
}));
vi.mock('@onebrain/domain', async (original) => ({
  ...(await original<typeof import('@onebrain/domain')>()),
  runAccessApply: async (deps: LoopDeps, ...rest: unknown[]) => {
    applied.calls.push([deps.env.DATABASE_LOOP_URL, ...rest]);
    if (applied.fails) throw applied.fails;
    return applied.outcome;
  },
  renewJobWords: async (_deps: unknown, workspaceId: string) => {
    applied.renewed.push(workspaceId);
    return 0;
  },
}));

afterEach(async () => {
  Object.assign(applied, { calls: [], outcome: 'done', fails: null, renewed: [] });
  await closeLoopDeps();
});

const url = 'postgres://onebrain_loop@127.0.0.1:9/none'; // never connected to: the job's work is a stub
/** The dependencies of a server with the loop, and what the job sent. */
const withLoop = () => {
  const sent: unknown[][] = [];
  const send = async (...job: unknown[]) => {
    sent.push(job);
    return 'job';
  };
  const deps = stubDeps();
  const env = { ...loadEnv({}), DATABASE_LOOP_URL: url };
  return { sent, deps: { ...deps, env, queue: { ...deps.queue, send } as typeof deps.queue } };
};
const payload = () => ({ workspaceId: randomUUID(), ruleId: randomUUID() });

it('works on the rule the payload names, with the signal that ends it, and sends nothing after', async () => {
  const job = payload();
  const { signal } = new AbortController();
  for (const outcome of ['done', 'waiting'] as const) {
    applied.outcome = outcome;
    const { deps, sent } = withLoop();
    await expect(jobs[QUEUES.accessApply](deps, job, signal)).resolves.toBeUndefined();
    const asks = expect.any(Function); // whether a rule that is on waits for its place
    expect(applied.calls.pop()).toEqual([url, job.workspaceId, job.ruleId, signal, asks]);
    expect(sent).toEqual([]);
  }
  expect(applied.renewed).toEqual([job.workspaceId, job.workspaceId]);
});

it('goes on in a new job, which can wait while this one still runs', async () => {
  const job = payload();
  applied.outcome = 'more';
  const { deps, sent } = withLoop();
  await handle(deps, job);
  expect(sent).toEqual([[QUEUES.accessApply, job, { singletonKey: job.ruleId }]]);
  // A rule that is on goes before the previews that wait.
  applied.outcome = 'first';
  const on = withLoop();
  await handle(on.deps, job);
  expect(on.sent).toEqual([[QUEUES.accessApply, job, { singletonKey: job.ruleId, priority: 1 }]]);
  // A short queue holds one waiting job a key, and any number that run.
  expect(QUEUE_POLICIES[QUEUES.accessApply]).toBe('short');
  expect(accessApplyKey(job)).toBe(job.ruleId);
});

it('refuses any other payload, and does nothing on a server without the loop', async () => {
  await expect(handle(withLoop().deps, { ...payload(), sentence: 'Pay' })).rejects.toThrow();
  await handle(stubDeps(), payload());
  expect(applied.calls).toEqual([]);
  expect(applied.renewed).toEqual([]);
});

it('fails into the queue retry on a real error', async () => {
  applied.fails = new Error('no database');
  await expect(handle(withLoop().deps, payload())).rejects.toThrow('no database');
  expect(applied.renewed).toEqual([]);
});
