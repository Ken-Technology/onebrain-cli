import { expect, it } from 'vitest';
import { z } from 'zod';
import { BadAnswer, EndpointTrouble, LoopWait } from '../../src/models/errors.ts';
import { createFakeProvider, FAKE_MODEL } from '../../src/models/fake.ts';

const Items = z.object({ items: z.array(z.string()) });
const request = {
  system: 'abcd',
  messages: [{ role: 'user' as const, content: 'abcdefgh' }],
  schemaName: 'items',
  jsonSchema: z.toJSONSchema(Items) as Record<string, unknown>,
};
const caught = async (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error,
  );

it('answers its steps in order, then an empty list, and records every request', async () => {
  const fake = createFakeProvider([{ answer: { items: ['a'] } }, { text: '{"items":["b"]}' }]);
  expect(fake.capabilities).toEqual({ strictSchema: true, batch: true });
  expect((await fake.complete(request, Items)).value).toEqual({ items: ['a'] });
  expect((await fake.complete(request, Items)).value).toEqual({ items: ['b'] });
  expect((await fake.complete(request, Items)).value).toEqual({ items: [] });
  expect(fake.calls).toEqual([request, request, request]);
  fake.script([{ answer: { items: ['c'] } }]);
  expect((await fake.complete(request, Items)).value).toEqual({ items: ['c'] });
});

it('reads an answer the way a real provider does: one inside a code fence parses', async () => {
  const fake = createFakeProvider([{ text: '```json\n{"items":["fenced"]}\n```' }]);
  expect((await fake.complete(request, Items)).value).toEqual({ items: ['fenced'] });
});

it('counts tokens by the fixed rule: a quarter of the characters, rounded up', async () => {
  const fake = createFakeProvider([{ text: '{"items":[]}' }]);
  const answer = await fake.complete(request, Items);
  // 4 + 8 characters in, 12 characters out.
  expect(answer.usage).toEqual({ inputTokens: 3, cachedTokens: 0, outputTokens: 3 });
  expect(answer.model).toBe(FAKE_MODEL);
});

it('fails as endpoint trouble when told to, with the kind and the status', async () => {
  const fake = createFakeProvider([
    { fail: 'unauthorized' },
    { fail: 'rate_limited' },
    { fail: 'server' },
    { fail: 'timeout' },
  ]);
  const seen: unknown[] = [];
  for (let i = 0; i < 4; i++) {
    const error = await caught(fake.complete(request, Items));
    expect(error).toBeInstanceOf(EndpointTrouble);
    seen.push([(error as EndpointTrouble).kind, (error as EndpointTrouble).status]);
  }
  expect(seen).toEqual([
    ['unauthorized', 401],
    ['rate_limited', 429],
    ['server', 503],
    ['timeout', null],
  ]);
});

it('throws BadAnswer for a wrong shape, text that is not JSON and an empty answer', async () => {
  const fake = createFakeProvider([
    { answer: { items: 'no' } },
    { text: 'Sure! Here it is' },
    { text: ' ' },
  ]);
  const kinds: unknown[] = [];
  const usage: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const error = await caught(fake.complete(request, Items));
    expect(error).toBeInstanceOf(BadAnswer);
    kinds.push((error as BadAnswer).kind);
    usage.push((error as BadAnswer).usage);
  }
  expect(kinds).toEqual(['wrong_shape', 'not_json', 'empty']);
  // Each came back and was paid for: it carries the tokens of its call (14, 16 and 1 characters out).
  expect(usage).toEqual(
    [4, 4, 1].map((outputTokens) => ({ inputTokens: 3, cachedTokens: 0, outputTokens })),
  );
  expect(new BadAnswer('bad_request').usage).toBeUndefined();
});

it('runs a batch: running until finished, then one result per job, by custom id', async () => {
  const fake = createFakeProvider();
  const id = await fake.submitBatch([
    { customId: 'one', request },
    { customId: 'two', request },
  ]);
  expect(await fake.batchResults(id)).toEqual({ state: 'running', results: [] });
  fake.script([{ answer: { items: ['a'] } }, { fail: 'server' }]);
  fake.finishBatches();
  expect(await fake.batchResults(id)).toEqual({
    state: 'finished',
    results: [
      {
        customId: 'one',
        ok: true,
        text: '{"items":["a"]}',
        usage: { inputTokens: 3, cachedTokens: 0, outputTokens: 4 },
      },
      { customId: 'two', ok: false, errorKind: 'server' },
    ],
  });
  fake.finishBatches(); // a finished batch keeps its results
  expect((await fake.batchResults(id)).results).toHaveLength(2);
  expect(await fake.batchResults('unknown')).toEqual({ state: 'failed', results: [] });
  expect(fake.calls).toHaveLength(2);
});

it('cancels a running batch, deletes only one that ended, and fails deletes when told to (task 41)', async () => {
  const fake = createFakeProvider();
  const running = await fake.submitBatch([{ customId: 'one', request }]);
  const done = await fake.submitBatch([{ customId: 'two', request }]);
  expect(await fake.deleteBatch(running)).toBe(false);
  await fake.cancelBatch(running);
  fake.finishBatches(); // a cancelled batch gets no result
  expect(await fake.batchResults(running)).toEqual({ state: 'failed', results: [] });
  fake.failDeletes(1);
  await expect(fake.deleteBatch(done)).rejects.toBeInstanceOf(EndpointTrouble);
  expect(await fake.deleteBatch(done)).toBe(true); // finished
  expect(await fake.deleteBatch(running)).toBe(true); // cancelled
  expect(fake.held()).toEqual([]);
  expect(fake.cancelled).toEqual([running]);
  expect(fake.deleted).toEqual([done, running]);
  expect(await fake.submitBatch([{ customId: 'three', request }])).toBe('fake-batch-3'); // ids stay unique
});

it('gives every error a name, a kind and a message that holds nothing else', () => {
  const trouble = new EndpointTrouble('server', 503);
  const bad = new BadAnswer('wrong_shape');
  const wait = new LoopWait('cap');
  expect([trouble.name, bad.name, wait.name]).toEqual(['EndpointTrouble', 'BadAnswer', 'LoopWait']);
  expect([trouble.message, bad.message, wait.message]).toEqual([
    'The model endpoint is in trouble: server (503)',
    'The model answer cannot be used: wrong_shape',
    'The loop waits: cap',
  ]);
  expect(new EndpointTrouble('timeout').status).toBeNull();
  expect(wait.reason).toBe('cap');
});
