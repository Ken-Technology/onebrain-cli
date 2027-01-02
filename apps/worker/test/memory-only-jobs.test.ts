// DEV-32585: how the worker reads the three queues of the memory-only change. Only what stays true
// once later tasks fill the handlers: what a handler does with a good payload is its task's test.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { workOptions } from '../src/work.ts';
import { stubDeps } from './helpers.ts';

it('reads the arrivals 20 at a time and the others one, the two a person waits for every half second', () => {
  const options = workOptions(loadEnv({}));
  expect(options[QUEUES.loopSource]).toEqual({ batchSize: 20, pollingIntervalSeconds: 0.5 });
  expect(options[QUEUES.accessCheck]).toEqual({ batchSize: 1, pollingIntervalSeconds: 0.5 });
  expect(options[QUEUES.accessApply]).toEqual({ batchSize: 1, localConcurrency: 4 });
});

it('refuses a payload that holds anything but the two ids', async () => {
  const [workspaceId, id] = [randomUUID(), randomUUID()];
  for (const [queue, name] of [
    [QUEUES.loopSource, 'sourceId'],
    [QUEUES.accessCheck, 'memoryId'],
    [QUEUES.accessApply, 'ruleId'],
  ] as const) {
    await expect(jobs[queue](stubDeps(), { workspaceId })).rejects.toThrow();
    await expect(
      jobs[queue](stubDeps(), { workspaceId, [name]: id, text: 'Acme renews in April' }),
    ).rejects.toThrow();
  }
});
