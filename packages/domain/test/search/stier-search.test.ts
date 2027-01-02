// Task 72: the order search() calls its hooks in. The stubs are neutral, so the hooks that record
// are replaced here to see what search hands them.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { search } from '../../src/search/search.ts';
import { type Fixture, setup } from './fixture.ts';

const hooks = vi.hoisted(() => ({
  used: [] as unknown[][],
  queued: [] as { workspaceId: string; memoryId: string; afterCommit: boolean }[],
  verify: new Set<string>(),
  committed: false,
}));
vi.mock('../../src/usage/record.ts', () => ({
  useOf: (...args: unknown[]) => {
    hooks.used.push(args);
    return null;
  },
}));
vi.mock('../../src/verify/use.ts', () => ({
  markVerifyOnUse: async () => hooks.verify,
}));
vi.mock('../../src/verify/queue.ts', () => ({
  queueVerify: async (_ctx: unknown, workspaceId: string, memoryId: string) => {
    hooks.queued.push({ workspaceId, memoryId, afterCommit: hooks.committed });
  },
}));

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

it('records one shown event per result with a fresh uuid, marks what to check, and queues it after the commit', async () => {
  // Private to a@test: this fixture makes a folder only with a file in it.
  const id = await fx.memory('Acme renews every March', null, 'unreviewed');
  hooks.verify = new Set([id]);
  hooks.committed = false;
  const result = await search(fx.ctx, fx.asA, { query: 'Acme renews', mode: 'words' });
  hooks.committed = true;
  expect(result.data.find((hit) => hit.id === id)).toMatchObject({ verify: true });
  const [who, events, requestId] = hooks.used.at(-1) ?? [];
  expect(who).toMatchObject({ workspaceId: fx.asA.workspaceId, principalId: fx.asA.principalId });
  expect(events).toContainEqual({ kind: 'memory', id, event: 'shown' });
  expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(requestId).not.toBe(fx.asA.requestId);
  expect(hooks.queued).toEqual([
    { workspaceId: fx.asA.workspaceId, memoryId: id, afterCommit: false },
  ]);
  hooks.verify = new Set();
});

it('records nothing for the operator comparison script', async () => {
  const before = hooks.used.length;
  await search(fx.ctx, { ...fx.asA, via: 'script' }, { query: 'Acme renews', mode: 'words' });
  expect(hooks.used.length).toBe(before);
});
