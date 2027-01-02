// DEV-33773: the two queues that check messages between agents against the access rules.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  JOB_PAYLOADS,
  messageCheckBoardJob,
  messageCheckJob,
  messageCheckKey,
  messageCheckOlderJob,
  messageCheckOlderKey,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

const job = { workspaceId: randomUUID() };

it('takes a workspace for the messages and nothing for the board, and never a text or a message', () => {
  expect(JOB_PAYLOADS[QUEUES.messageCheck]).toBe(messageCheckJob);
  expect(messageCheckJob.parse(job)).toEqual(job);
  expect(() => messageCheckJob.parse({ ...job, text: 'Dana starts at 95,000 EUR' })).toThrow();
  // One job per message was a thousand jobs for a thousand messages (the review's finding 4).
  expect(() => messageCheckJob.parse({ ...job, messageId: randomUUID() })).toThrow();
  expect(() => messageCheckJob.parse({ workspaceId: 'acme' })).toThrow();
  expect(() => messageCheckJob.parse({})).toThrow();
  expect(JOB_PAYLOADS[QUEUES.messageCheckBoard]).toBe(messageCheckBoardJob);
  expect(messageCheckBoardJob.parse({})).toEqual({});
  expect(() => messageCheckBoardJob.parse(job)).toThrow();
  expect(JOB_PAYLOADS[QUEUES.messageCheckOlder]).toBe(messageCheckOlderJob);
  expect(messageCheckOlderJob.parse(job)).toEqual(job);
  expect(() => messageCheckOlderJob.parse({ ...job, messageId: randomUUID() })).toThrow();
  expect(() => messageCheckOlderJob.parse({})).toThrow();
});

it('gives both 15 minutes, two retries and one day of history', () => {
  for (const queue of [QUEUES.messageCheck, QUEUES.messageCheckBoard, QUEUES.messageCheckOlder]) {
    expect(QUEUE_OPTIONS[queue]).toEqual({
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
      deleteAfterSeconds: 86_400,
    });
  }
});

it('keeps one waiting job per workspace, and one job for the board at all', () => {
  expect(QUEUE_POLICIES[QUEUES.messageCheck]).toBe('short');
  expect(messageCheckKey(job)).toBe(job.workspaceId);
  expect(QUEUE_POLICIES[QUEUES.messageCheckBoard]).toBe('exclusive');
  // One of the older messages waits per workspace, also while another one of it runs.
  expect(QUEUE_POLICIES[QUEUES.messageCheckOlder]).toBe('short');
  expect(messageCheckOlderKey(job)).toBe(job.workspaceId);
});
