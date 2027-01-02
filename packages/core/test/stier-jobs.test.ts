import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  JOB_PAYLOADS,
  memoryVerifyKey,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

const workspaceId = randomUUID();
const id = randomUUID();
const NAMES = {
  memoryVerify: 'memory-verify',
  usageRollup: 'usage-rollup',
  dreamTick: 'dream-tick',
  dreamFolder: 'dream-folder',
  qualityJudge: 'quality-judge',
  qualityRollup: 'quality-rollup',
  erasure: 'erasure',
  digestEmail: 'digest-email',
  chunkContext: 'chunk-context',
} as const;
// The three queues that name one row. The other six are scheduled and take the empty payload.
const WITH_IDS: Record<string, Record<string, string>> = {
  'memory-verify': { workspaceId, memoryId: id },
  'dream-folder': { workspaceId, runId: id },
  erasure: { workspaceId, erasureId: id },
};
const queues = Object.values(NAMES);
const payloads = JOB_PAYLOADS as Record<string, (typeof JOB_PAYLOADS)[keyof typeof JOB_PAYLOADS]>;

it('names the nine S-tier queues', () => {
  expect(QUEUES).toMatchObject(NAMES);
});

it('takes ids only: two ids on the three queues that name a row, nothing on the six scheduled ones', () => {
  for (const queue of queues) {
    const payload = WITH_IDS[queue] ?? {};
    expect(payloads[queue]?.parse(payload)).toEqual(payload);
    expect(() => payloads[queue]?.parse({ ...payload, text: 'Acme renews in April' })).toThrow();
    expect(() => payloads[queue]?.parse(null)).toThrow();
  }
  for (const [queue, payload] of Object.entries(WITH_IDS)) {
    expect(() => payloads[queue]?.parse({})).toThrow();
    expect(() => payloads[queue]?.parse({ ...payload, workspaceId: 'acme' })).toThrow();
  }
});

it('gives each 15 minutes and two retries, and keeps one waiting memory-verify job per memory', () => {
  const options = QUEUE_OPTIONS as Record<string, unknown>;
  const policies = QUEUE_POLICIES as Record<string, unknown>;
  for (const queue of queues) {
    // The two that run once per memory or hour keep a finished job a day, the rest pg-boss's seven.
    const busy = queue === 'memory-verify' || queue === 'chunk-context';
    expect(options[queue]).toEqual({
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
      ...(busy ? { deleteAfterSeconds: 86_400 } : {}),
    });
    expect(policies[queue]).toBe(queue === 'memory-verify' ? 'short' : 'standard');
  }
  expect(memoryVerifyKey({ memoryId: id })).toBe(id);
});
