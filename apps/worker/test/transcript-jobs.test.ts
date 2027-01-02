// Cloud task 03 (DEV-20381): the four transcript queues are registered, strict about their
// payload, and return at once until their own task fills them; three are scheduled.
import { readFileSync } from 'node:fs';
import { loadEnv, QUEUE_OPTIONS, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { workOptions } from '../src/work.ts';
import { ID, stubDeps } from './helpers.ts';

const SCHEDULED = [QUEUES.transcriptsSweep, QUEUES.transcriptsMove, QUEUES.transcriptExpire];

it.each(SCHEDULED)(
  '%s takes the empty payload its schedule sends and refuses any other',
  async (queue) => {
    await expect(jobs[queue](stubDeps(), {})).resolves.toBeUndefined();
    await expect(jobs[queue](stubDeps(), null)).rejects.toThrow(/expected object/i);
    await expect(jobs[queue](stubDeps(), { workspaceId: ID })).rejects.toThrow(/unrecognized key/i);
  },
);

it('loop-summarize takes a workspace and a source id, and nothing else', async () => {
  const handle = jobs[QUEUES.loopSummarize];
  await expect(handle(stubDeps(), { workspaceId: ID, sourceId: ID })).resolves.toBeUndefined();
  await expect(handle(stubDeps(), { workspaceId: ID })).rejects.toThrow();
  await expect(handle(stubDeps(), { workspaceId: 'x', sourceId: ID })).rejects.toThrow();
  await expect(handle(stubDeps(), { workspaceId: ID, sourceId: ID, text: 'x' })).rejects.toThrow(
    /unrecognized key/i,
  );
});

it('gives each queue its policy, expiry and readers', () => {
  const all = [...SCHEDULED, QUEUES.loopSummarize];
  expect(all.map((queue) => QUEUE_POLICIES[queue])).toEqual([
    'standard',
    'exclusive',
    'standard',
    'short',
  ]);
  expect(all.map((queue) => QUEUE_OPTIONS[queue].expireInSeconds)).toEqual([900, 900, 900, 900]);
  const options = workOptions(loadEnv({ LOOP_CONCURRENCY: '4' }));
  expect(options[QUEUES.transcriptsMove]).toEqual({ batchSize: 1 });
  expect(options[QUEUES.loopSummarize]).toEqual({ batchSize: 1, localConcurrency: 4 });
});

it('schedules sweep, move and expire at their times, and never loop-summarize', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  for (const [name, cron] of [
    ['transcriptsSweep', '50 2 * * *'],
    ['transcriptsMove', '* * * * *'],
    ['transcriptExpire', '30 5 * * *'],
  ] as const) {
    const quoted = cron.replaceAll('*', '\\*');
    expect(source, name).toMatch(new RegExp(`\\[QUEUES\\.${name},\\s*'${quoted}'\\]`));
  }
  expect(source).not.toMatch(/QUEUES\.loopSummarize/);
});
