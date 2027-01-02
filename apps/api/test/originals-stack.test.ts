// The test stack's part of web Stage 3: one originals store for the API and the worker, and a way
// to run one queue's job. The store itself is tested in packages/core/test/local-file-store.test.ts.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './acceptance/helpers.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
let stack: Stack;

beforeAll(async () => {
  stack = await startStack();
});
afterAll(() => stack?.stop());

it.skipIf(onImage)(
  'gives the API a store with no free-space floor, on its own directory',
  async () => {
    const files = stack.ctx?.files;
    if (!files) throw new Error('the stack has no originals store');
    expect(stack.ctx?.env.ORIGINALS_MIN_FREE_BYTES).toBe(0);
    const key = `${randomUUID()}/${randomUUID()}`;
    await files.put(key, new Uint8Array([1, 2, 3]));
    expect([...((await files.get(key)) ?? [])]).toEqual([1, 2, 3]);
    const listed: string[] = [];
    for await (const item of files.list('')) listed.push(item.key);
    expect(listed).toEqual([key]); // a new directory for each stack
    await files.delete(key); // a file with no row: the next test's sweep would report it
  },
);

it('runs one queue: its job when the job takes no payload, then everything queued', async () => {
  await stack.runQueue(QUEUES.originalsSweep);
  await stack.runQueue(QUEUES.activityRollup);
  await stack.runQueue(QUEUES.chunk); // a chunk job needs a payload: this only drains
});
