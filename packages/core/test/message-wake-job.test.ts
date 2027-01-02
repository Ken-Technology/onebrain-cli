// DEV-34829: the queue of the minute that looks after the wake webhooks of agents.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  JOB_PAYLOADS,
  messageWakeJob,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

it('has no payload: no id, and never a key or an address', () => {
  expect(QUEUES.messageWake).toBe('message-wake');
  expect(JOB_PAYLOADS[QUEUES.messageWake]).toBe(messageWakeJob);
  expect(messageWakeJob.parse({})).toEqual({});
  for (const wrong of [
    { workspaceId: randomUUID() },
    { key: 'a-key' },
    { url: 'https://example.com/hook' },
  ]) {
    expect(() => messageWakeJob.parse(wrong)).toThrow();
  }
});

it('one waits at a time, with 15 minutes, two retries and one day of history', () => {
  expect(QUEUE_POLICIES[QUEUES.messageWake]).toBe('exclusive');
  expect(QUEUE_OPTIONS[QUEUES.messageWake]).toMatchObject({
    retryLimit: 2,
    expireInSeconds: 900,
    deleteAfterSeconds: 86_400,
  });
});
