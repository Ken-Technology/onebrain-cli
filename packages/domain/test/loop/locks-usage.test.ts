import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { lockForLoop } from '../../src/loop/lock.ts';
import { listLoopLocks } from '../../src/loop/locks-list.ts';
import { getLoopUsage } from '../../src/loop/usage.ts';
import { type MeteringFixture, meteringFixture } from './metering-fixture.ts';

const DAY = 86_400_000;
let fx: MeteringFixture;
let adminName = '';

beforeAll(async () => {
  fx = await meteringFixture();
  await putFile(fx.ctx, fx.asAdmin, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asEditor, { path: 'me/diary.md', body: 'Mine.', baseVersion: 0 });
  ({ display_name: adminName } = await fx.one<{ display_name: string }>(
    sql`select display_name from principals where id = ${fx.adminId}`,
  ));
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from loop_locks`);
  await fx.admin.execute(sql`delete from model_usage`);
});

const nodeId = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.workspaceId} and path = ${path}`,
    )
  ).id;
/** A lock written as the database owner, as if by `lockedBy`. */
const lockRow = (node: string, lockedBy: string) =>
  fx.admin.execute(sql`insert into loop_locks (workspace_id, node_id, locked_by)
    values (${fx.workspaceId}, ${node}, ${lockedBy})`);
const deletedFolder = async () =>
  (
    await fx.one<{ id: string }>(sql`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${fx.workspaceId}, 'folder', 'old', ${`old-${randomUUID()}`}, '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit', now())
    returning id`)
  ).id;
const usageRow = (
  at: Date,
  jobKind: 'extract' | 'merge' | 'draft',
  chars: number,
  cost: number,
  ws = fx.workspaceId,
) =>
  fx.admin.execute(sql`insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read,
      input_tokens, cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${ws}, ${jobKind}, 'fake', 'fake-model', ${chars}, 0, 0, 0, ${cost}, false,
            ${at.toISOString()}::timestamptz)`);
const utcDate = (at: Date) => at.toISOString().slice(0, 10);
const lastEvent = async () =>
  fx.one<{ action: string; detail: Record<string, unknown> }>(sql`
    select action, detail from audit_events where workspace_id = ${fx.workspaceId}
    order by seq desc limit 1`);

describe('listLoopLocks', () => {
  it('lists every lock by path, with when and by whom', async () => {
    const notes = await lockForLoop(fx.ctx, fx.asAdmin, { path: 'notes/plan.md' });
    const acme = await lockForLoop(fx.ctx, fx.asAdmin, { path: 'clients/acme' });
    expect(await listLoopLocks(fx.ctx, fx.asAdmin)).toEqual({
      data: [
        {
          path: 'clients/acme',
          lockedAt: acme.lockedAt,
          lockedBy: { id: fx.adminId, displayName: adminName },
        },
        {
          path: 'notes/plan.md',
          lockedAt: notes.lockedAt,
          lockedBy: { id: fx.adminId, displayName: adminName },
        },
      ],
    });
  });

  it('names a locker who is gone as unknown', async () => {
    const gone = randomUUID();
    await lockRow(await nodeId('notes/plan.md'), gone);
    expect((await listLoopLocks(fx.ctx, fx.asAdmin)).data).toEqual([
      {
        path: 'notes/plan.md',
        lockedAt: expect.any(String),
        lockedBy: { id: gone, displayName: 'unknown' },
      },
    ]);
  });

  it("leaves out a lock on a deleted node and on another person's private file", async () => {
    await lockRow(await deletedFolder(), fx.adminId);
    await lockRow(await nodeId('me/diary.md'), fx.adminId); // b@test's private file
    expect(await listLoopLocks(fx.ctx, fx.asAdmin)).toEqual({ data: [] });
  });

  it('answers a workspace admin who is a person and nobody else', async () => {
    await expect(listLoopLocks(fx.ctx, fx.asEditor)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listLoopLocks(fx.ctx, fx.asAdminsAgent)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(listLoopLocks(fx.ctx, { ...fx.asAdmin, scopes: ['write'] })).rejects.toMatchObject(
      { code: 'insufficient_scope' },
    );
  });

  it('records loop.locks.read with the count', async () => {
    await lockForLoop(fx.ctx, fx.asAdmin, { path: 'notes/plan.md' });
    await listLoopLocks(fx.ctx, fx.asAdmin);
    expect(await lastEvent()).toEqual({ action: 'loop.locks.read', detail: { count: 1 } });
  });
});

describe('getLoopUsage', () => {
  it('sums pages and cents by UTC day and job, oldest first, rounding each on its own', async () => {
    const now = new Date();
    const threeDaysAgo = new Date(now.getTime() - 3 * DAY);
    await usageRow(now, 'extract', 4_000, 15_000);
    await usageRow(now, 'extract', 2_001, 1); // with the row above: 6,001 chars, 15,001 micro-USD
    await usageRow(now, 'merge', 2_500, 5_000);
    await usageRow(threeDaysAgo, 'draft', 3_000, 10_000);
    await usageRow(new Date(now.getTime() - 40 * DAY), 'extract', 9_000, 90_000); // too old
    await usageRow(now, 'extract', 9_000, 90_000, fx.otherWorkspaceId); // another workspace
    expect(await getLoopUsage(fx.ctx, fx.asAdmin, { days: 30 })).toEqual({
      data: [
        { date: utcDate(threeDaysAgo), jobKind: 'draft', pagesRead: 1, costCents: 1 },
        { date: utcDate(now), jobKind: 'extract', pagesRead: 3, costCents: 2 },
        { date: utcDate(now), jobKind: 'merge', pagesRead: 1, costCents: 1 },
      ],
    });
    // days: 3 is today and the two days before it.
    expect(
      (await getLoopUsage(fx.ctx, fx.asAdmin, { days: 3 })).data.map((d) => d.jobKind),
    ).toEqual(['extract', 'merge']);
    expect((await getLoopUsage(fx.ctx, fx.asAdmin, { days: 4 })).data).toHaveLength(3);
  });

  it('reads 30 days by default and refuses a days it cannot read', async () => {
    await usageRow(new Date(Date.now() - 29 * DAY), 'merge', 1, 1);
    await usageRow(new Date(Date.now() - 31 * DAY), 'merge', 1, 1);
    expect((await getLoopUsage(fx.ctx, fx.asAdmin, {})).data).toHaveLength(1);
    expect(await getLoopUsage(fx.ctx, fx.asAdmin, { days: 90 })).toMatchObject({
      data: [expect.anything(), expect.anything()],
    });
    for (const days of [0, 91, 2.5]) {
      await expect(getLoopUsage(fx.ctx, fx.asAdmin, { days })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it('answers a workspace admin who is a person and nobody else', async () => {
    await expect(getLoopUsage(fx.ctx, fx.asEditor, {})).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(getLoopUsage(fx.ctx, fx.asAdminsAgent, {})).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('records loop.usage.read with the number of days', async () => {
    await getLoopUsage(fx.ctx, fx.asAdmin, { days: 7 });
    expect(await lastEvent()).toEqual({ action: 'loop.usage.read', detail: { days: 7 } });
  });
});
