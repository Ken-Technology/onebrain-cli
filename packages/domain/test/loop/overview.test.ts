import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { getLoopActivity } from '../../src/loop/activity.ts';
import { getLoopOverview } from '../../src/loop/overview.ts';
import { type MeteringFixture, meteringFixture } from './metering-fixture.ts';

const DAY = 86_400_000;
let fx: MeteringFixture;
let openFolder = ''; // notes: every member reads it
let openFile = ''; // notes/plan.md
let hiddenFile = ''; // clients/acme/plan.md: clients/acme is restricted with no grant, so only admin@test reads it

const nodeId = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.workspaceId} and path = ${path}`,
    )
  ).id;

beforeAll(async () => {
  fx = await meteringFixture();
  await putFile(fx.ctx, fx.asAdmin, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asAdmin, {
    path: 'clients/acme/plan.md',
    body: 'The plan.',
    baseVersion: 0,
  });
  await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${fx.folderId}`);
  openFolder = await nodeId('notes');
  openFile = await nodeId('notes/plan.md');
  hiddenFile = await nodeId('clients/acme/plan.md');
  // admin@test is an admin of the other workspace too, where the loop was never switched on.
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.otherWorkspaceId}, ${fx.adminId}, 'admin')`,
  );
});
afterAll(() => fx?.close());
beforeEach(async () => {
  for (const table of [
    'model_usage',
    'extractions',
    'loop_batches',
    'improvements',
    'memories',
    'source_items',
  ]) {
    await fx.admin.execute(sql.raw(`delete from ${table}`));
  }
  await fx.admin.execute(sql`update loop_settings set enabled = true, monthly_cap_cents = 500,
    paused_reason = null where workspace_id = ${fx.workspaceId}`);
});

/** An improvement proposed by a person, written as the database owner. */
const improvement = (
  node: string,
  status: string,
  at: { created?: Date; decided?: Date | null } = {},
) =>
  fx.admin.execute(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                              status, proposed_by, decided_at, created_at)
    values (${fx.workspaceId}, ${node}, 1, '\\x00', '\\x00', '\\x00', ${status}, ${fx.adminId},
            ${at.decided ? at.decided.toISOString() : null}::timestamptz,
            ${(at.created ?? new Date()).toISOString()}::timestamptz)`);
/** A memory in a folder, or private to `owner` when `folder` is null. */
const memory = (folder: string | null, owner: string | null, created = new Date()) =>
  fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key, created_at)
    values (${fx.workspaceId}, ${folder}, ${owner}, '\\x00', ${fx.adminId}, ${randomUUID()},
            ${created.toISOString()}::timestamptz)`);
const source = async (folder: string | null, owner: string | null) => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id, content_enc, content_hash)
    values (${fx.workspaceId}, 'session', ${folder}, ${owner}, '\\x00', ${randomUUID()})
    returning id`);
  return (row as { id: string }).id;
};
const extraction = (sourceId: string, state: string, ordinal = 0) =>
  fx.admin.execute(sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    values (${fx.workspaceId}, ${sourceId}, ${ordinal}, ${state})`);
/** The calendar date of `at` in `tz`, as YYYY-MM-DD. */
const dateIn = (tz: string, at = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
const lastEvent = async () =>
  fx.one<{ action: string; detail: Record<string, unknown> }>(sql`
    select action, detail from audit_events where workspace_id = ${fx.workspaceId}
    order by seq desc limit 1`);

describe('getLoopOverview', () => {
  it('answers any member, each count of what that member may read', async () => {
    await improvement(openFile, 'pending');
    await improvement(hiddenFile, 'pending');
    await memory(openFolder, null);
    await memory(fx.folderId, null);
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      pendingImprovements: 1,
      memoriesThisWeek: 1,
    });
    expect(await getLoopOverview(fx.ctx, fx.asAdmin)).toMatchObject({
      pendingImprovements: 2,
      memoriesThisWeek: 2,
    });
  });

  it('counts a private memory for its owner alone', async () => {
    await memory(null, fx.editorId);
    expect((await getLoopOverview(fx.ctx, fx.asEditor)).memoriesThisWeek).toBe(1);
    expect((await getLoopOverview(fx.ctx, fx.asAdmin)).memoriesThisWeek).toBe(0);
  });

  it('counts what was accepted in the last 7 days by when it was decided, or made when applied directly', async () => {
    await improvement(openFile, 'accepted', { decided: new Date(Date.now() - DAY) });
    await improvement(openFile, 'accepted', { decided: null }); // a direct apply
    await improvement(openFile, 'accepted', {
      created: new Date(Date.now() - 20 * DAY),
      decided: new Date(Date.now() - 8 * DAY),
    });
    await improvement(openFile, 'dismissed', { decided: new Date() });
    await memory(openFolder, null, new Date(Date.now() - 8 * DAY));
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      pendingImprovements: 0,
      acceptedThisWeek: 2,
      memoriesThisWeek: 0,
    });
  });

  it('counts the changes the gate holds, those it dropped and those the loop applied itself in the last 7 days, of what the member may read (S-tier D1)', async () => {
    /** A change of the loop, written as the database owner. */
    const change = (
      node: string,
      status: string,
      over: { decided?: Date; applied?: number; privateTo?: string } = {},
    ) =>
      fx.admin.execute(sql`
        insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                  status, proposed_by, decided_at, applied_version, private_to)
        values (${fx.workspaceId}, ${node}, 1, '\\x00', '\\x00', '\\x00', ${status}, ${fx.agentId},
                ${over.decided ? over.decided.toISOString() : null}::timestamptz,
                ${over.applied ?? null}::int, ${over.privateTo ?? null}::uuid)`);
    const dayAgo = new Date(Date.now() - DAY);
    const longAgo = new Date(Date.now() - 8 * DAY);
    await change(openFile, 'deferred');
    await change(openFile, 'deferred', { privateTo: fx.editorId }); // the editor's own private one
    await change(openFile, 'dropped', { decided: dayAgo });
    await change(openFile, 'dropped', { decided: longAgo });
    await change(openFile, 'accepted', { decided: dayAgo, applied: 2 }); // applied by the gate
    await change(openFile, 'accepted', { decided: dayAgo }); // a person's accept: no applied_version
    await change(openFile, 'accepted', { decided: longAgo, applied: 3 });
    await change(hiddenFile, 'deferred');
    await change(hiddenFile, 'dropped', { decided: new Date() });
    await change(hiddenFile, 'accepted', { decided: new Date(), applied: 2 });
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      pendingImprovements: 0,
      deferred: 2,
      dropped: 1,
      applied: 1,
      acceptedThisWeek: 2,
    });
    expect(await getLoopOverview(fx.ctx, fx.asAdmin)).toMatchObject({
      pendingImprovements: 0,
      deferred: 2, // not the editor's private one
      dropped: 2,
      applied: 2,
      acceptedThisWeek: 3,
    });
  });

  it("shows a member the loop's switch, pause and last model call, which only admins read in its tables", async () => {
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      enabled: true,
      paused: null,
      lastRunAt: null,
    });
    const at = new Date(Date.now() - 60_000);
    await fx.spend(5_000_000, at); // 500 cents: the whole cap
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      enabled: true,
      paused: 'cap',
      lastRunAt: at.toISOString(),
    });
    await fx.admin.execute(sql`delete from model_usage`);
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'endpoint' where workspace_id = ${fx.workspaceId}`,
    );
    expect((await getLoopOverview(fx.ctx, fx.asEditor)).paused).toBe('endpoint');
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.workspaceId}`,
    );
    expect(await getLoopOverview(fx.ctx, fx.asEditor)).toMatchObject({
      enabled: false,
      paused: null,
    });
  });

  it('waits on the cap while a batch is in flight, as GET loop/status does', async () => {
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.workspaceId}`,
    );
    // A stored cap with nothing in flight and room left is not a wait: the next job clears it.
    expect((await getLoopOverview(fx.ctx, fx.asEditor)).paused).toBeNull();
    await fx.admin.execute(sql`
      insert into loop_batches (workspace_id, endpoint, kind, items, state, estimate_microusd)
      values (${fx.workspaceId}, 'fake', 'extract', '[]'::jsonb, 'submitted', 1)`);
    expect((await getLoopOverview(fx.ctx, fx.asEditor)).paused).toBe('cap');
  });

  it('reads a workspace whose loop was never switched on as off and empty', async () => {
    const inOther = { ...fx.asAdmin, workspaceId: fx.otherWorkspaceId, workspaceSlug: 'other' };
    expect(await getLoopOverview(fx.ctx, inOther)).toEqual({
      enabled: false,
      paused: null,
      pendingImprovements: 0,
      acceptedThisWeek: 0,
      memoriesThisWeek: 0,
      lastRunAt: null,
      deferred: 0,
      dropped: 0,
      applied: 0,
    });
  });

  it('needs the read scope and records loop.overview.read with the switch and the pause, no count', async () => {
    await expect(
      getLoopOverview(fx.ctx, { ...fx.asEditor, scopes: ['write'] }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
    await getLoopOverview(fx.ctx, fx.asEditor);
    expect(await lastEvent()).toEqual({
      action: 'loop.overview.read',
      detail: { enabled: true, paused: null },
    });
  });

  it('refuses a key limited to one folder: its counts would be of the whole workspace', async () => {
    await expect(
      getLoopOverview(fx.ctx, { ...fx.asEditor, pathPrefix: 'notes' }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
    await expect(
      getLoopActivity(fx.ctx, { ...fx.asEditor, pathPrefix: 'notes' }, { days: 7 }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
  });
});

describe('getLoopActivity', () => {
  it('answers one entry a day, oldest first, ending today in the time zone asked for', async () => {
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'europe/berlin']) {
      const { data } = await getLoopActivity(fx.ctx, fx.asEditor, { days: 7, tz });
      expect(data).toHaveLength(7);
      expect(data.at(-1)?.date).toBe(dateIn(tz));
      expect(data[0]?.date).toBe(dateIn(tz, new Date(Date.now() - 6 * DAY)));
      expect(
        data.every((d) => d.sourcesRead + d.memories + d.proposed + d.accepted + d.dismissed === 0),
      ).toBe(true);
    }
  });

  it('puts a count on its calendar day in the time zone asked for', async () => {
    const at = new Date(Date.now() - 20 * 3_600_000); // 20 hours ago
    await improvement(openFile, 'pending', { created: at });
    // UTC+14 and UTC-11: 25 hours apart, so the two zones see different dates.
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const { data } = await getLoopActivity(fx.ctx, fx.asEditor, { days: 3, tz });
      expect(data.filter((d) => d.proposed > 0).map((d) => [d.date, d.proposed])).toEqual([
        [dateIn(tz, at), 1],
      ]);
    }
  });

  it('counts what the caller may read: improvements made and decided, memories, sources the loop finished', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * DAY);
    await improvement(openFile, 'accepted', { created: twoDaysAgo, decided: new Date() });
    await improvement(openFile, 'dismissed', { created: twoDaysAgo, decided: twoDaysAgo });
    await improvement(hiddenFile, 'pending');
    await memory(openFolder, null);
    await memory(fx.folderId, null);
    const open = await source(openFolder, null);
    await extraction(open, 'done', 0);
    await extraction(open, 'done', 1); // two windows of one source: one source read
    await extraction(await source(openFolder, null), 'extracted'); // not finished
    await extraction(await source(fx.folderId, null), 'done'); // in clients/acme
    await extraction(await source(null, fx.editorId), 'done'); // private to b@test

    const today = dateIn('UTC');
    const before = dateIn('UTC', twoDaysAgo);
    const editor = (await getLoopActivity(fx.ctx, fx.asEditor, { days: 7, tz: 'UTC' })).data;
    expect(editor.find((d) => d.date === today)).toEqual({
      date: today,
      sourcesRead: 2,
      memories: 1,
      proposed: 0,
      accepted: 1,
      dismissed: 0,
    });
    expect(editor.find((d) => d.date === before)).toEqual({
      date: before,
      sourcesRead: 0,
      memories: 0,
      proposed: 2,
      accepted: 0,
      dismissed: 1,
    });
    const admin = (await getLoopActivity(fx.ctx, fx.asAdmin, { days: 7, tz: 'UTC' })).data;
    expect(admin.find((d) => d.date === today)).toEqual({
      date: today,
      sourcesRead: 2, // notes and clients/acme; b@test's private session is not admin@test's
      memories: 2,
      proposed: 1,
      accepted: 1,
      dismissed: 0,
    });
  });

  it('reads 7 days by default and at most 90, and refuses what it cannot read', async () => {
    expect((await getLoopActivity(fx.ctx, fx.asEditor, {})).data).toHaveLength(7);
    expect((await getLoopActivity(fx.ctx, fx.asEditor, { days: 90 })).data).toHaveLength(90);
    for (const days of [0, 91, 2.5, Number.NaN]) {
      await expect(getLoopActivity(fx.ctx, fx.asEditor, { days })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'days is a whole number from 1 to 90',
      });
    }
    for (const tz of ['Mars/Olympus', '+05:00', '']) {
      await expect(getLoopActivity(fx.ctx, fx.asEditor, { days: 7, tz })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'tz is not a time zone',
      });
    }
  });

  it('needs the read scope and records loop.activity.read with the number of days', async () => {
    await expect(
      getLoopActivity(fx.ctx, { ...fx.asEditor, scopes: ['write'] }, { days: 7 }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
    await getLoopActivity(fx.ctx, fx.asEditor, { days: 30 });
    expect(await lastEvent()).toEqual({ action: 'loop.activity.read', detail: { days: 30 } });
  });
});
