// DEV-33779: the two jobs of the message board. What they do is in packages/domain/test/messages.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { workOptions } from '../src/work.ts';
import { stubDeps } from './helpers.ts';

const domain = vi.hoisted(() => ({ ticks: [] as unknown[][], writes: [] as unknown[][] }));
vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@onebrain/domain')>()),
  queueMessageSummaries: async (...args: unknown[]) => {
    domain.ticks.push(args);
    return { unanswered: 1, sent: 0, failed: 0 };
  },
  writeMessageSummary: async (...args: unknown[]) => {
    domain.writes.push(args);
  },
}));

const tick = jobs[QUEUES.messageSummaryTick];
const write = jobs[QUEUES.messageSummary];
const talk = { workspaceId: randomUUID(), talkId: randomUUID() };
// Nothing connects: a pool opens its first connection on its first query.
const withLoop = () => ({
  ...stubDeps(),
  env: loadEnv({
    DATABASE_LOOP_URL: 'postgres://onebrain_loop:unused@localhost:1/unused',
    EMBEDDINGS: 'fake',
  }),
});

beforeEach(() => {
  domain.ticks.length = 0;
  domain.writes.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => closeLoopDeps());

it('without DATABASE_LOOP_URL the minute still runs, with no loop', async () => {
  const { signal } = new AbortController();
  await tick(stubDeps(), {}, signal);
  expect(domain.ticks).toHaveLength(1);
  expect(domain.ticks[0]?.[1]).toBeNull();
  expect(domain.ticks[0]?.[2]).toEqual({ signal });
  await write(stubDeps(), talk);
  expect(domain.writes[0]?.slice(1)).toEqual([null, talk]);
});

it('with it, both get the loop', async () => {
  await tick(withLoop(), {});
  await write(withLoop(), talk);
  for (const [, loop] of [domain.ticks[0], domain.writes[0]] as unknown[][]) {
    expect(loop).toMatchObject({ provider: expect.any(Function) });
  }
});

it('refuses any other payload', async () => {
  await expect(tick(withLoop(), talk)).rejects.toThrow();
  await expect(write(withLoop(), { ...talk, text: 'x' })).rejects.toThrow();
  await expect(write(withLoop(), {})).rejects.toThrow();
  expect([...domain.ticks, ...domain.writes]).toEqual([]);
});

it('two readers look every half second for a summary', () => {
  const options = workOptions(loadEnv({}));
  expect(options[QUEUES.messageSummary]).toEqual({
    batchSize: 1,
    pollingIntervalSeconds: 0.5,
    localConcurrency: 2,
  });
  expect(options[QUEUES.messageSummaryTick]).toEqual({ batchSize: 1 });
});
