import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { effectiveWritePolicy } from '../../src/improvements/policy.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const policyOf = async (path: string) => {
  const id = await fx.nodeId(path);
  return withPrincipal(fx.ctx.db, fx.asA, (tx) => effectiveWritePolicy(tx, id));
};

it('is direct when every folder up to the root inherits (S-tier D1)', async () => {
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'p/q/r'));
  expect(await policyOf('p/q/r')).toBe('direct');
});

it('leaves effective_write_policy as it was for an older worker or API during a deploy: review where no folder sets one; the new code reads effective_write_policy_v2', async () => {
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'old/w'));
  const id = await fx.nodeId('old/w');
  const [row] = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    tx.execute<{ old: string; v2: string }>(
      sql`select effective_write_policy(${id}::uuid) as old, effective_write_policy_v2(${id}::uuid) as v2`,
    ),
  );
  expect(row).toEqual({ old: 'review', v2: 'direct' });
  await fx.setPolicy('old', 'direct');
  const [set] = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    tx.execute<{ old: string; v2: string }>(
      sql`select effective_write_policy(${id}::uuid) as old, effective_write_policy_v2(${id}::uuid) as v2`,
    ),
  );
  expect(set).toEqual({ old: 'direct', v2: 'direct' });
});

it("an agent's write in a folder with no policy is a new version, and its delete is allowed", async () => {
  await putFile(fx.ctx, fx.asA, { path: 'open/plan.md', body: 'v1', baseVersion: 0 });
  const wrote = await putFile(fx.ctx, fx.asAgent, {
    path: 'open/plan.md',
    body: 'v2',
    baseVersion: 1,
  });
  expect(wrote).toMatchObject({ version: 2 });
  await deleteNode(fx.ctx, fx.asAgent, { path: 'open/plan.md' });
  const [row] = await fx.admin.execute<{ deleted: boolean }>(
    sql`select deleted_at is not null as deleted from nodes where path = 'open/plan.md'`,
  );
  expect(row?.deleted).toBe(true);
});

it("a folder an admin set to review takes no agent's write", async () => {
  await putFile(fx.ctx, fx.asA, { path: 'kept/plan.md', body: 'v1', baseVersion: 0 });
  await fx.setPolicy('kept', 'review');
  await expect(
    putFile(fx.ctx, fx.asAgent, { path: 'kept/plan.md', body: 'v2', baseVersion: 1 }),
  ).rejects.toMatchObject({ code: 'forbidden' });
  expect(await fx.currentVersion('kept/plan.md')).toBe(1);
});

it('takes the nearest folder that does not inherit, for a folder and for a file', async () => {
  await fx.setPolicy('p', 'direct');
  expect(await policyOf('p/q/r')).toBe('direct');
  await fx.setPolicy('p/q', 'review');
  expect(await policyOf('p/q/r')).toBe('review');
  await fx.setPolicy('p/q/r', 'direct');
  await putFile(fx.ctx, fx.asA, { path: 'p/q/r/notes.md', body: 'x', baseVersion: 0 });
  expect(await policyOf('p/q/r/notes.md')).toBe('direct');
});
