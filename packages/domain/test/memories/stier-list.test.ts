import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getMemory } from '../../src/memories/get.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

it('reads the S-tier columns, and lists an archived memory only when asked', async () => {
  const save = async (text: string) =>
    (await remember(fx.ctx, fx.asAgent, { text, folder: 'clients/acme' })).memory;
  const live = await save('Acme pays yearly');
  const old = await save('Acme paid monthly in 2024');
  await fx.admin.execute(sql`
    update memories
       set status = 'archived', archived_at = now(), prior_status = 'unreviewed',
           source_tier = 6, verify_state = 'unsupported', kind = 'opinion'
     where id = ${old.id}`);

  const ids = async (input: Parameters<typeof listMemories>[2]) =>
    (await listMemories(fx.ctx, fx.asA, input)).data.map((memory) => memory.id);
  expect(await ids({ folder: 'clients/acme' })).toEqual([live.id]);
  expect((await ids({ folder: 'clients/acme', includeArchived: true })).sort()).toEqual(
    [live.id, old.id].sort(),
  );
  expect(await ids({ status: 'archived' })).toEqual([old.id]);
  expect(await ids({ status: 'archived', kind: 'opinion' })).toEqual([old.id]);
  await expect(listMemories(fx.ctx, fx.asA, { status: 'gone' })).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'status is one of unreviewed, accepted, rejected, retired, archived',
  });

  expect(await getMemory(fx.ctx, fx.asA, { id: old.id })).toMatchObject({
    status: 'archived',
    kind: 'opinion',
    sourceTier: 6,
    untrusted: true,
    verification: 'unsupported',
    archivedAt: expect.any(String),
  });
  const read = await getMemory(fx.ctx, fx.asA, { id: live.id });
  expect(read.sourceTier).toBe(4); // an agent's save: tier 4, whether written or read from null
  expect(read).not.toHaveProperty('untrusted');
  expect(read).not.toHaveProperty('archivedAt');
});

it('kind=fact lists a memory saved with no kind, as search counts it (D13 stores null)', async () => {
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/kinds'));
  const save = async (text: string, kind?: 'fact' | 'decision') =>
    (await remember(fx.ctx, fx.asA, { text, folder: 'clients/kinds', ...(kind ? { kind } : {}) }))
      .memory;
  const none = await save('Kinds Co is based in Lisbon');
  const fact = await save('Kinds Co has forty staff', 'fact');
  const decision = await save('We chose to bill Kinds Co yearly', 'decision');
  expect(none.kind).toBeNull();

  const ids = async (kind: 'fact' | 'decision') =>
    (await listMemories(fx.ctx, fx.asA, { folder: 'clients/kinds', kind })).data
      .map((memory) => memory.id)
      .sort();
  expect(await ids('fact')).toEqual([none.id, fact.id].sort());
  expect(await ids('decision')).toEqual([decision.id]);
});
