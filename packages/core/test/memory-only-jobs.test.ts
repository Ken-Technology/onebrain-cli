// DEV-32585: the three queues of the memory-only change, as later tasks send to them.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  accessApplyJob,
  accessCheckJob,
  JOB_PAYLOADS,
  loopSourceJob,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

const workspaceId = randomUUID();
const id = randomUUID();
const CASES = [
  [
    QUEUES.loopSource,
    loopSourceJob,
    { workspaceId, sourceId: id },
    { workspaceId, sourceId: 'acme' },
  ],
  [
    QUEUES.accessCheck,
    accessCheckJob,
    { workspaceId, memoryId: id },
    { workspaceId, memoryId: 'acme' },
  ],
  [
    QUEUES.accessApply,
    accessApplyJob,
    { workspaceId, ruleId: id },
    { workspaceId, ruleId: 'acme' },
  ],
] as const;

it('takes two ids and nothing else', () => {
  for (const [queue, schema, payload, badId] of CASES) {
    expect(JOB_PAYLOADS[queue]).toBe(schema);
    expect(schema.parse(payload)).toEqual(payload);
    expect(() => schema.parse({ ...payload, text: 'Acme renews in April' })).toThrow();
    expect(() => schema.parse({ ...payload, workspaceId: 'acme' })).toThrow();
    expect(() => schema.parse(badId)).toThrow();
    expect(() => schema.parse({ workspaceId })).toThrow();
  }
});

it('gives each 15 minutes, two retries, one day of history and one waiting job per key', () => {
  for (const [queue] of CASES) {
    expect(QUEUE_OPTIONS[queue]).toEqual({
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
      deleteAfterSeconds: 86_400,
    });
    expect(QUEUE_POLICIES[queue]).toBe('short');
  }
});
