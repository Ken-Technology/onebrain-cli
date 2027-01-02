// Task 72: what a read hands to the use, feedback, "why" and confidence hooks.
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { getMemory } from '../../src/memories/get.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { getSkill } from '../../src/skills/get.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

const hooks = vi.hoisted(() => ({ used: [] as unknown[][], feedback: [] as unknown[] }));
vi.mock('../../src/usage/record.ts', () => ({
  recordUse: async (...args: unknown[]) => {
    hooks.used.push(args);
  },
}));
vi.mock('../../src/usage/feedback.ts', () => {
  const apply = async (_tx: unknown, _caller: unknown, feedback: unknown) => {
    hooks.feedback.push(feedback);
  };
  // A read's verdict goes through applyReadFeedback, POST feedback's through applyFeedback.
  return { applyFeedback: apply, applyReadFeedback: apply, giveFeedback: async () => {} };
});
// The numbers of the two hooks differ, so each answer tells which one it carries: a read of one
// memory its why's (DEV-37210), a list attachConfidence's.
vi.mock('../../src/why/memory.ts', async (original) => {
  const real = await original<typeof import('../../src/why/memory.ts')>();
  return {
    ...real,
    memoryWhy: async (...args: Parameters<typeof real.memoryWhy>) => {
      const why = await real.memoryWhy(...args);
      return why && { ...why, confidence: 0.37 };
    },
  };
});
vi.mock('../../src/salience/attach.ts', () => ({
  attachConfidence: async (_tx: unknown, memories: { confidence?: number }[]) => {
    for (const memory of memories) memory.confidence = 0.42;
  },
  // What remember gives the memory it has just written (DEV-35560).
  attachNewConfidence: (memory: { confidence?: number }) => {
    memory.confidence = 0.42;
  },
}));

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

it('a memory read is one read event, takes feedback, and carries its confidence', async () => {
  const { memory } = await remember(fx.ctx, fx.asA, {
    text: 'Acme likes Fridays',
    folder: 'clients/acme',
  });
  const read = await getMemory(fx.ctx, fx.asA, { id: memory.id, feedback: 'useful' });
  expect(hooks.feedback.at(-1)).toEqual({ kind: 'memory', id: memory.id, verdict: 'useful' });
  expect(hooks.used.at(-1)?.[2]).toEqual([{ kind: 'memory', id: memory.id, event: 'read' }]);
  expect(read.why?.confidence).toBe(0.37);
  expect(read.confidence).toBe(0.37);
  const page = await listMemories(fx.ctx, fx.asA, { folder: 'clients/acme' });
  expect(page.data.every((item) => item.confidence === 0.42)).toBe(true);
});

// A file read writes its use row through record_file_read (packages/db/sql/251-file-read.sql), not
// recordUse, so these read usage_events where the memory test reads the recordUse hook.
const reads = async (id: string) =>
  await fx.admin.execute(
    sql`select item_kind, event from usage_events where item_id = ${id}::uuid and event = 'read'`,
  );

it('a file read is one read event, except a read for its version only', async () => {
  await putFile(fx.ctx, fx.asA, { path: 'clients/acme/notes.md', body: '# Notes', baseVersion: 0 });
  const file = await getFile(fx.ctx, fx.asA, { path: 'clients/acme/notes.md', feedback: 'wrong' });
  expect(hooks.feedback.at(-1)).toEqual({ kind: 'file', id: file.id, verdict: 'wrong' });
  expect(await reads(file.id)).toEqual([{ item_kind: 'file', event: 'read' }]);
  await getFile(fx.ctx, fx.asA, { path: 'clients/acme/notes.md', use: false });
  await getFile(fx.ctx, { ...fx.asA, via: 'script' }, { path: 'clients/acme/notes.md' });
  expect(await reads(file.id)).toHaveLength(1);
});

// DEV-15055: a skill's file is a skill everywhere, as search shows it.
const SKILL_MD = '---\nname: deploy\ndescription: Deploy on Fridays.\n---\nDeploy on Fridays.\n';

it("a read of a skill's file records it, and its feedback, as a skill", async () => {
  await putFile(fx.ctx, fx.asA, { path: 'tools/deploy/SKILL.md', body: SKILL_MD, baseVersion: 0 });
  const file = await getFile(fx.ctx, fx.asA, { path: 'tools/deploy/SKILL.md', feedback: 'useful' });
  expect(hooks.feedback.at(-1)).toEqual({ kind: 'skill', id: file.id, verdict: 'useful' });
  expect(await reads(file.id)).toEqual([{ item_kind: 'skill', event: 'read' }]);
});

it('a skill read takes feedback on the skill, and none for a skill at another path', async () => {
  await putFile(fx.ctx, fx.asA, {
    path: 'ops/ship/SKILL.md',
    body: SKILL_MD.replace('deploy', 'ship'),
    baseVersion: 0,
  });
  const [folder] = await fx.admin.execute<{ id: string }>(
    sql`select id from nodes where workspace_id = ${fx.kenso} and path = 'ops/ship'`,
  );
  const skill = await getSkill(fx.ctx, fx.asA, {
    name: 'ship',
    path: 'ops/ship',
    feedback: 'wrong',
  });
  expect(skill.path).toBe('ops/ship');
  expect(hooks.feedback.at(-1)).toEqual({ kind: 'skill', id: folder?.id, verdict: 'wrong' });
  const before = hooks.feedback.length;
  await expect(
    getSkill(fx.ctx, fx.asA, { name: 'ship', path: 'elsewhere/ship', feedback: 'useful' }),
  ).rejects.toMatchObject({ code: 'not_found' });
  expect(hooks.feedback.length).toBe(before);
});
