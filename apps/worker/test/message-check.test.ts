// DEV-33773, DEV-34665: the message check jobs, from the payload a queue holds to the domain's one call.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { type LoopDeps, MESSAGE_CHECKS_AT_ONCE } from '@onebrain/domain';
import { afterEach, expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { type JobDeps, workOptions } from '../src/work.ts';
import { stubDeps } from './helpers.ts';

const NOTHING = { judged: 0, again: 0, failed: 0 };
const domain = vi.hoisted(() => ({
  calls: [] as unknown[][],
  fails: null as Error | null,
  board: {},
  left: false,
  more: false,
  settled: 1,
  minutes: 0, // how often the minute looked for older messages
  older: { judged: 0, outcome: 'done' },
}));
vi.mock('@onebrain/domain', async (original) => {
  const called = (name: string, loop: LoopDeps | null, ...rest: unknown[]) => {
    domain.calls.push([name, loop?.env.DATABASE_LOOP_URL ?? null, ...rest]);
    if (domain.fails) throw domain.fails;
  };
  return {
    ...(await original<typeof import('@onebrain/domain')>()),
    checkMessages: async (
      _deps: unknown,
      loop: LoopDeps | null,
      workspaceId: string,
      options: { onMore?: () => Promise<void> },
    ) => {
      called('messages', loop, workspaceId);
      if (domain.more) await options.onMore?.();
      return { delivered: 0, refused: domain.settled, left: domain.left };
    },
    queueOlderChecks: async () => {
      domain.minutes += 1;
      return 0;
    },
    judgeOlderMessages: async (
      _deps: unknown,
      loop: LoopDeps | null,
      workspaceId: string,
      options: unknown,
    ) => {
      called('older', loop, workspaceId, options);
      return domain.older;
    },
    checkForBoard: async (_deps: unknown, loop: LoopDeps | null, options: unknown) => {
      called('board', loop, options);
      return domain.board;
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(domain, {
    calls: [],
    fails: null,
    board: NOTHING,
    left: false,
    more: false,
    settled: 1,
    minutes: 0,
    older: { judged: 0, outcome: 'done' },
  });
  await closeLoopDeps();
});

const url = 'postgres://onebrain_loop@127.0.0.1:9/none'; // never connected to: the checks are stubs
const withLoop = () => ({ ...stubDeps(), env: { ...loadEnv({}), DATABASE_LOOP_URL: url } });
const payload = () => ({ workspaceId: randomUUID() });
/** Deps whose queue keeps what was sent to it. */
const withQueue = () => {
  const sent: unknown[][] = [];
  const send = async (...job: unknown[]) => {
    sent.push(job);
    return 'job-id';
  };
  return { deps: { ...withLoop(), queue: { send } as unknown as JobDeps['queue'] }, sent };
};

it('checks the workspace the payload names, also on a server without the loop', async () => {
  const job = payload();
  for (const [deps, loop] of [
    [withLoop(), url],
    [stubDeps(), null],
  ] as const) {
    domain.calls = [];
    await expect(jobs[QUEUES.messageCheck](deps, job)).resolves.toBeUndefined();
    expect(domain.calls).toEqual([['messages', loop, job.workspaceId]]);
  }
});

it('queues the next job of the workspace when more wait, and none when nothing does', async () => {
  const job = payload();
  const { deps, sent } = withQueue();
  await jobs[QUEUES.messageCheck](deps, job);
  expect(sent).toEqual([]);
  domain.left = true;
  await jobs[QUEUES.messageCheck](deps, job);
  // Behind the jobs of the other workspaces, and one for the workspace however many wait.
  const queued = [QUEUES.messageCheck, job, { singletonKey: job.workspaceId }];
  expect(sent).toEqual([queued]);
  // And one more while it works, when it took its 20 and more are there.
  domain.more = true;
  await jobs[QUEUES.messageCheck](deps, job);
  expect(sent).toEqual([queued, queued, queued]);
  // A job that settled nothing queues no next one, or the two would follow each other for ever.
  Object.assign(domain, { more: false, settled: 0 });
  await jobs[QUEUES.messageCheck](deps, job);
  expect(sent).toHaveLength(3);
});

it('hands the board’s check its signal, and logs counts only, and none when it did nothing', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
  const { signal } = new AbortController();
  domain.board = NOTHING;
  await jobs[QUEUES.messageCheckBoard](withLoop(), {}, signal);
  await jobs[QUEUES.messageCheckBoard](withLoop(), {});
  expect(domain.calls).toEqual([
    ['board', url, { signal }],
    ['board', url, {}],
  ]);
  expect(lines).toEqual([]);
  domain.board = { judged: 3, again: 1, failed: 0 };
  await jobs[QUEUES.messageCheckBoard](withLoop(), {});
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { message: 'Checked messages between agents', judged: 3, again: 1, failed: 0 },
  ]);
});

it('looks for older messages every minute, but not on a server without the loop', async () => {
  await jobs[QUEUES.messageCheckBoard](withLoop(), {});
  expect(domain.minutes).toBe(1);
  await jobs[QUEUES.messageCheckBoard](stubDeps(), {});
  expect(domain.minutes).toBe(1);
  expect(domain.calls).toHaveLength(2);
});

it('goes on with the older messages in a new job when its time ran out, and logs counts only', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
  const job = payload();
  const { signal } = new AbortController();
  const { deps, sent } = withQueue();
  // One that waits for the model, or for a rule that is being applied, is sent again by the minute's job.
  for (const outcome of ['done', 'waiting', 'taken']) {
    domain.older = { judged: 0, outcome };
    await jobs[QUEUES.messageCheckOlder](deps, job, signal);
  }
  expect(domain.calls).toEqual(
    Array.from({ length: 3 }, () => ['older', url, job.workspaceId, { signal }]),
  );
  expect([sent, lines]).toEqual([[], []]);
  domain.older = { judged: 1_600, outcome: 'more' };
  await jobs[QUEUES.messageCheckOlder](deps, job);
  expect(sent).toEqual([[QUEUES.messageCheckOlder, job, { singletonKey: job.workspaceId }]]);
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { message: 'Checked older messages between agents', judged: 1_600, outcome: 'more' },
  ]);
});

it('refuses any other payload before it does anything', async () => {
  const text = 'Dana starts at 95,000 EUR';
  await expect(jobs[QUEUES.messageCheck](withLoop(), { ...payload(), text })).rejects.toThrow();
  const messageId = randomUUID(); // the payload of before: one job for each message
  await expect(
    jobs[QUEUES.messageCheck](withLoop(), { ...payload(), messageId }),
  ).rejects.toThrow();
  await expect(jobs[QUEUES.messageCheckBoard](withLoop(), { text })).rejects.toThrow();
  await expect(
    jobs[QUEUES.messageCheckOlder](withLoop(), { ...payload(), text }),
  ).rejects.toThrow();
  expect(domain.calls).toEqual([]);
});

it('fails into the queue retry on a real error', async () => {
  domain.fails = new Error('no database');
  await expect(jobs[QUEUES.messageCheck](withLoop(), payload())).rejects.toThrow('no database');
  await expect(jobs[QUEUES.messageCheckBoard](withLoop(), {})).rejects.toThrow('no database');
  await expect(jobs[QUEUES.messageCheckOlder](withLoop(), payload())).rejects.toThrow(
    'no database',
  );
});

it('reads the messages an agent waits for every half second, four at a time, of which one workspace has three', () => {
  const options = workOptions(loadEnv({}));
  expect(options[QUEUES.messageCheck]).toEqual({
    batchSize: 1,
    pollingIntervalSeconds: 0.5,
    localConcurrency: 4,
  });
  expect(options[QUEUES.messageCheckBoard]).toEqual({ batchSize: 1 });
  // One workspace's older messages take hours: another one's have the second reader.
  expect(options[QUEUES.messageCheckOlder]).toEqual({ batchSize: 1, localConcurrency: 2 });
  expect(MESSAGE_CHECKS_AT_ONCE).toBeLessThan(options[QUEUES.messageCheck].localConcurrency ?? 0);
});
