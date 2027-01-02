import { randomUUID } from 'node:crypto';
import { loadEnv } from '@onebrain/core';
import { createTestDatabase } from '@onebrain/db/testing';
import { afterEach, expect, it, vi } from 'vitest';
import type { LoopState } from '../../src/loop/guard.ts';
import { forgetOrphans } from '../../src/loop/tick/orphans.ts';
import { loopTick, TICK_STEPS, type TickStep } from '../../src/loop/tick.ts';
import type { LoopDeps } from '../../src/types.ts';

// Which workspaces have the loop on, as the guard would say. A missing id is off.
// `agentless` are the workspaces whose one-brain agent is gone: the guard says so and answers null.
const guard = vi.hoisted(() => ({
  states: new Map<string, unknown>(),
  broken: '',
  agentless: [] as string[],
}));
vi.mock('../../src/loop/guard.ts', () => ({
  loadLoopState: async (_deps: unknown, id: string, options?: { onNoAgent?: () => void }) => {
    if (id === guard.broken) throw new Error(`cannot read ${id}`);
    if (guard.agentless.includes(id)) options?.onNoAgent?.();
    return guard.states.get(id) ?? null;
  },
}));

// The one step the tick also runs where the loop is off. Its own tests are in orphans.test.ts.
vi.mock('../../src/loop/tick/orphans.ts', () => ({ forgetOrphans: vi.fn(async () => 0) }));

const [W1, W2, W3] = [randomUUID(), randomUUID(), randomUUID()];
const deps = (ids: string[]) =>
  ({ db: { execute: async () => ids.map((id) => ({ id })) } }) as unknown as LoopDeps;
const on = (...ids: string[]) => {
  guard.states.clear();
  for (const id of ids) guard.states.set(id, { workspaceId: id } as LoopState);
};
afterEach(() => {
  guard.broken = '';
  guard.agentless = [];
  vi.restoreAllMocks();
});

it('lists the seven steps in the order they run, none of which changes a file', () => {
  expect(TICK_STEPS.map(([name]) => name)).toEqual([
    'queueExtractions',
    'queueAccessChecks',
    'queueAccessApplies',
    'forgetOrphans',
    'scanInstructions',
    'queueChecks',
    'queueSummaries',
  ]);
});

it('runs every step in order, one workspace at a time, where the loop is on, and adds up the counts', async () => {
  on(W1, W3);
  const order: string[] = [];
  const step = (name: string, count: number): [string, TickStep] => [
    name,
    async (_deps, state) => {
      order.push(`${state.workspaceId}:${name}`);
      return count;
    },
  ];
  const report = await loopTick(deps([W1, W2, W3]), [step('a', 2), step('b', 5)]);
  expect(order).toEqual([`${W1}:a`, `${W1}:b`, `${W3}:a`, `${W3}:b`]);
  expect(report).toEqual({ workspaces: 2, failed: 0, counts: { a: 4, b: 10 } });
});

it('logs a step that throws by name, without its message, and runs the next one', async () => {
  on(W1, W2);
  guard.broken = W2;
  const marker = `text-${randomUUID()}`;
  const logged: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line) => void logged.push(String(line)));
  const report = await loopTick(deps([W1, W2]), [
    ['bad', async () => Promise.reject(new Error(`Failed query: params: ${marker}`))],
    ['good', async () => 3],
  ]);
  expect(report).toEqual({ workspaces: 1, failed: 2, counts: { bad: 0, good: 3 } });
  expect(logged.join('\n')).toContain('"step":"bad"');
  expect(logged.join('\n')).toContain('"step":"loadLoopState"');
  expect(logged.join('\n')).not.toContain(marker);
  expect(logged.join('\n')).not.toContain(`${W2}:`); // the guard's message is not logged either
});

it('runs forgetOrphans also where the loop is off, for the workspaces loop_orphan_workspaces() names, and nowhere twice', async () => {
  on(W1);
  const calls: string[] = [];
  vi.mocked(forgetOrphans).mockImplementation(async (_deps, state) => {
    calls.push(state.workspaceId);
    if (state.workspaceId === W3) throw new Error('cannot erase');
    return 2;
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // This stub answers both lists with the same ids: W1 has the loop on, W2 and W3 have it off.
  const report = await loopTick(deps([W1, W2, W3]), [
    ['forgetOrphans', forgetOrphans],
    ['after', async () => 1],
  ]);
  expect(calls).toEqual([W1, W2, W3]);
  expect(report).toEqual({ workspaces: 1, failed: 1, counts: { forgetOrphans: 4, after: 1 } });

  // A list without the step asks for no second list and runs nothing where the loop is off.
  calls.length = 0;
  const asked: unknown[] = [];
  const counting = {
    db: {
      execute: async (query: unknown) => {
        asked.push(query);
        return [{ id: W1 }, { id: W2 }];
      },
    },
  } as unknown as LoopDeps;
  await loopTick(counting, [['a', async () => 1]]);
  expect(calls).toEqual([]);
  expect(asked).toHaveLength(1);
  vi.mocked(forgetOrphans).mockImplementation(async () => 0);
});

it('says once per run, by id, which workspaces have the loop on and no one-brain agent', async () => {
  on(W1);
  guard.agentless = [W2, W3];
  const warned: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void warned.push(String(line)));
  vi.spyOn(console, 'warn').mockImplementation((line) => void warned.push(String(line)));
  const report = await loopTick(deps([W1, W2, W3]), [['step', async () => 1]]);
  expect(report).toEqual({ workspaces: 1, failed: 0, counts: { step: 1 } });
  const lines = warned.filter((line) => line.includes('no one-brain agent'));
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'warn', workspaceIds: [W2, W3] });

  // Every workspace has its agent: nothing is said.
  warned.length = 0;
  guard.agentless = [];
  await loopTick(deps([W1, W2]), [['step', async () => 1]]);
  expect(warned.filter((line) => line.includes('no one-brain agent'))).toEqual([]);
});

it('reads the workspaces as onebrain_loop through loop_workspaces(), and finds none in a new database', async () => {
  const database = await createTestDatabase();
  try {
    const real = { db: database.connect('loop'), env: loadEnv({}) } as unknown as LoopDeps;
    expect(await loopTick(real)).toEqual({
      workspaces: 0,
      failed: 0,
      counts: Object.fromEntries(TICK_STEPS.map(([name]) => [name, 0])),
    });
  } finally {
    await database.drop();
  }
});
