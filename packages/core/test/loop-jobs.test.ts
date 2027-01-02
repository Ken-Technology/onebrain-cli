import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  BULK_PRIORITY,
  FRESH_EXTRACT_PRIORITY,
  FRESH_SUMMARY_PRIORITY,
  JOB_PAYLOADS,
  loopExtractionKey,
  loopProposeKey,
  loopSourceKey,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

const workspaceId = randomUUID();
const id = randomUUID();
const draft = { workspaceId, kind: 'edit' as const, nodeId: id, privateTo: null, memoryIds: [id] };

it('takes ids only on every loop queue, and nothing else', () => {
  expect(JOB_PAYLOADS[QUEUES.loopTick].parse({})).toEqual({});
  expect(JOB_PAYLOADS[QUEUES.loopBatch].parse({})).toEqual({});
  for (const queue of [QUEUES.loopExtract, QUEUES.loopMerge]) {
    const job = { workspaceId, extractionId: id };
    expect(JOB_PAYLOADS[queue].parse(job)).toEqual(job);
    expect(() => JOB_PAYLOADS[queue].parse({ ...job, text: 'x' })).toThrow();
    expect(() => JOB_PAYLOADS[queue].parse({ workspaceId })).toThrow();
  }
  expect(JOB_PAYLOADS[QUEUES.loopPropose].parse(draft)).toEqual(draft);
  expect(
    JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, kind: 'new-skill', privateTo: id }),
  ).toBeTruthy();
  for (const kind of ['fix', 'reverify'] as const) {
    expect(JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, kind, memoryIds: [] })).toEqual({
      ...draft,
      kind,
      memoryIds: [],
    });
  }
  expect(() => JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, kind: 'rewrite' })).toThrow();
  expect(() => JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, body: '# x' })).toThrow();
  const many = Array.from({ length: 61 }, () => randomUUID());
  expect(() => JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, memoryIds: many })).toThrow();
  expect(
    JOB_PAYLOADS[QUEUES.loopPropose].parse({ ...draft, memoryIds: many.slice(1) }),
  ).toBeTruthy();
  expect(JOB_PAYLOADS[QUEUES.loopRun].parse({ workspaceId })).toEqual({ workspaceId });
  expect(JOB_PAYLOADS[QUEUES.loopRun].parse({ workspaceId, sourcesSince: '2026-11-01' })).toEqual({
    workspaceId,
    sourcesSince: '2026-11-01',
  });
  expect(() =>
    JOB_PAYLOADS[QUEUES.loopRun].parse({ workspaceId, sourcesSince: 'yesterday' }),
  ).toThrow();
  expect(() =>
    JOB_PAYLOADS[QUEUES.loopRun].parse({ workspaceId, sourcesSince: '2026-11-01T00:00:00Z' }),
  ).toThrow();
});

it('gives every loop queue 15 minutes, two retries and a day of finished jobs, and a singleton key where a model call waits', () => {
  const loop = [
    QUEUES.loopTick,
    QUEUES.loopBatch,
    QUEUES.loopExtract,
    QUEUES.loopMerge,
    QUEUES.loopPropose,
    QUEUES.loopRun,
    QUEUES.loopSettle,
  ];
  for (const queue of loop) {
    expect(QUEUE_OPTIONS[queue]).toEqual({
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
      deleteAfterSeconds: 86_400,
    });
  }
  expect(loop.map((queue) => QUEUE_POLICIES[queue])).toEqual([
    'standard',
    'standard',
    'short',
    'short',
    'short',
    'standard',
    'standard',
  ]);
  expect(loopExtractionKey({ extractionId: id })).toBe(id);
  expect(loopProposeKey(draft)).toBe(`edit:${id}:-`);
  expect(loopProposeKey({ ...draft, kind: 'new-file', privateTo: workspaceId })).toBe(
    `new-file:${id}:${workspaceId}`,
  );
});

it('sends a source that just arrived before the backlog, one waiting job per source (DEV-32621)', () => {
  // Above the default (0) the tick sends the backlog at, beside the fresh summaries.
  expect([FRESH_EXTRACT_PRIORITY, FRESH_SUMMARY_PRIORITY, BULK_PRIORITY]).toEqual([10, 10, -10]);
  expect(QUEUE_POLICIES[QUEUES.loopSource]).toBe('short');
  expect(loopSourceKey({ sourceId: id })).toBe(id);
});
