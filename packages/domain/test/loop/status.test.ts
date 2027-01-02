import { randomUUID } from 'node:crypto';
import { withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { getLearningState, getLoopStatus } from '../../src/loop/status.ts';
import { type MeteringFixture, meteringFixture } from './metering-fixture.ts';

const DAY = 86_400_000;
const lastMonth = () => new Date(Date.now() - 40 * DAY); // always an earlier calendar month
let fx: MeteringFixture;
let fileId = '';
let folderId = '';

beforeAll(async () => {
  fx = await meteringFixture();
  await putFile(fx.ctx, fx.asAdmin, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  const [file] = await fx.admin.execute<{ id: string; parent_id: string }>(
    sql`select id, parent_id from nodes where workspace_id = ${fx.workspaceId} and path = 'notes/plan.md'`,
  );
  fileId = file?.id ?? '';
  folderId = file?.parent_id ?? '';
  // The admin is an admin of the other workspace too, where the loop was never switched on.
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.otherWorkspaceId}, ${fx.adminId}, 'admin')`,
  );
});
afterAll(() => fx?.close());
beforeEach(async () => {
  for (const table of ['model_usage', 'extractions', 'improvements', 'memories', 'source_items']) {
    await fx.admin.execute(sql.raw(`delete from ${table}`));
  }
  await fx.admin.execute(sql`update loop_settings set enabled = true, monthly_cap_cents = 500, paused_reason = null,
    enabled_at = now() - interval '1 hour' where workspace_id = ${fx.workspaceId}`);
});

const status = () => getLoopStatus(fx.ctx, fx.asAdmin);
const source = async (
  over: { kind?: string; folder?: string | null; owner?: string | null; createdAt?: Date } = {},
) => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id, content_enc, content_hash, created_at)
    values (${fx.workspaceId}, ${over.kind ?? 'session'}, ${over.folder === undefined ? folderId : over.folder},
            ${over.owner ?? null}, '\\x00', ${randomUUID()}, ${(over.createdAt ?? new Date()).toISOString()}::timestamptz)
    returning id`);
  return (row as { id: string }).id;
};
const extraction = (sourceId: string, state: string, ordinal = 0) =>
  fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal, state)
    values (${fx.workspaceId}, ${sourceId}, ${ordinal}, ${state})`);
const memory = async (
  over: { author?: string; folder?: string | null; owner?: string | null; createdAt?: Date } = {},
) => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, author_principal_id, on_behalf_of, dedupe_key, created_at)
    values (${fx.workspaceId}, ${over.folder === undefined ? folderId : over.folder}, ${over.owner ?? null}, '\\x00',
            ${over.author ?? fx.agentId}, ${over.owner ?? null}, ${randomUUID()},
            ${(over.createdAt ?? new Date()).toISOString()}::timestamptz)
    returning id`);
  return (row as { id: string }).id;
};
const improvement = async (
  over: {
    status?: string;
    proposedBy?: string;
    privateTo?: string | null;
    decidedAt?: Date | null;
    deferredReason?: string;
  } = {},
) => {
  const decided = over.decidedAt === undefined ? null : over.decidedAt;
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status, proposed_by, private_to, decided_at, deferred_reason)
    values (${fx.workspaceId}, ${fileId}, 1, '\\x00', '\\x00', '\\x00', ${over.status ?? 'pending'},
            ${over.proposedBy ?? fx.agentId}, ${over.privateTo ?? null}, ${decided ? decided.toISOString() : null}::timestamptz,
            ${over.deferredReason ?? null})
    returning id`);
  return (row as { id: string }).id;
};
const usageRow = (
  at: Date,
  ws: string,
  n: { chars: number; input: number; cached: number; output: number; cost: number },
) =>
  fx.admin.execute(sql`insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
      cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${ws}, 'extract', 'fake', 'fake-model', ${n.chars}, ${n.input}, ${n.cached}, ${n.output}, ${n.cost}, false,
            ${at.toISOString()}::timestamptz)`);
const runEvent = (
  action: string,
  detail: Record<string, unknown>,
  ws = fx.workspaceId,
  outcome = 'ok',
) =>
  fx.admin.execute(sql`insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, resource_id, request_id, outcome, detail)
    values (${ws}, ${fx.agentId}, ${action}, 'workspace', ${ws}, 'status-test', ${outcome}, ${JSON.stringify(detail)}::jsonb)`);
const deletedFolder = async () =>
  (
    await fx.one<{ id: string }>(sql`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${fx.workspaceId}, 'folder', 'old', ${`old-${randomUUID()}`}, '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit', now())
    returning id`)
  ).id;

describe('getLoopStatus', () => {
  it('answers a workspace admin who is a person, and nobody else', async () => {
    await expect(getLoopStatus(fx.ctx, fx.asEditor)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(getLoopStatus(fx.ctx, fx.asAdminsAgent)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(status()).resolves.toMatchObject({ enabled: true });
  });

  it('reads a workspace that never switched the loop on as off and empty', async () => {
    const inOther = { ...fx.asAdmin, workspaceId: fx.otherWorkspaceId, workspaceSlug: 'other' };
    expect(await getLoopStatus(fx.ctx, inOther)).toEqual({
      enabled: false,
      paused: null,
      accessCheckWaits: null,
      sourcesWaiting: 0,
      memoriesThisMonth: 0,
      proposals: { pending: 0, applied: 0, deferred: 0, dropped: 0, deferredByReason: {} },
      usage: {
        calls: 0,
        charsRead: 0,
        pagesRead: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costCents: 0,
        inFlightCents: 0,
      },
      monthlyCapCents: null,
      lastRun: null,
      transcripts: { dueIn30Days: 0, waitingForSummary: 0, neverRead: 0 },
    });
  });

  it("adds up this month's usage of its own workspace, in pages and in cents rounded up", async () => {
    await usageRow(new Date(), fx.workspaceId, {
      chars: 4_000,
      input: 1_000,
      cached: 200,
      output: 100,
      cost: 15_001,
    });
    await usageRow(new Date(), fx.workspaceId, {
      chars: 2_500,
      input: 500,
      cached: 0,
      output: 50,
      cost: 5_000,
    });
    await usageRow(lastMonth(), fx.workspaceId, {
      chars: 9_999,
      input: 9,
      cached: 9,
      output: 9,
      cost: 999_999,
    });
    await usageRow(new Date(), fx.otherWorkspaceId, {
      chars: 7_777,
      input: 7,
      cached: 7,
      output: 7,
      cost: 123_456,
    });
    const found = await status();
    expect(found.usage).toEqual({
      calls: 2,
      charsRead: 6_500,
      pagesRead: 3,
      inputTokens: 1_500,
      cachedTokens: 200,
      outputTokens: 150,
      costCents: 2, // 2.0001: to the nearest cent, as money is read
      inFlightCents: 0,
    });
    expect(found.monthlyCapCents).toBe(500);
  });

  it('shows the estimate of the batches still at the provider beside what was spent, and counts it against the cap (task 41)', async () => {
    await usageRow(new Date(), fx.workspaceId, {
      chars: 0,
      input: 0,
      cached: 0,
      output: 0,
      cost: 1,
    });
    const batch = (state: string, estimate: number, ws = fx.workspaceId) =>
      fx.admin.execute(sql`insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items, state, estimate_microusd)
        values (${ws}, ${randomUUID()}, 'fake', 'extract', '[]'::jsonb, ${state}, ${estimate})`);
    try {
      await batch('submitted', 2_500_001);
      await batch('finished', 9_000_000); // closed: what it cost is in model_usage instead
      await batch('submitted', 7_000_000, fx.otherWorkspaceId);
      const found = await status();
      expect(found.usage).toMatchObject({ costCents: 1, inFlightCents: 251 });
      expect(found.paused).toBeNull(); // 2,500,002 of 5,000,000
      // The batch job stored cap: it found no room for its next item while a batch runs.
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.workspaceId}`,
      );
      expect((await status()).paused).toBe('cap');
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = null where workspace_id = ${fx.workspaceId}`,
      );
      await batch('submitted', 2_499_998); // with what was spent, exactly the cap
      expect((await status()).paused).toBe('cap');
      // Nothing in flight: a stored cap alone is read live, as before.
      await fx.admin.execute(sql`update loop_batches set state = 'failed'`);
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.workspaceId}`,
      );
      expect(await status()).toMatchObject({ paused: null, usage: { inFlightCents: 0 } });
    } finally {
      await fx.admin.execute(sql`delete from loop_batches`);
    }
  });

  it('counts waiting sources: queued, submitted or extracted rows, and live sources since switch-on with none', async () => {
    await source(); // shared session, no extraction: waiting
    const privateOne = await source({ folder: null, owner: fx.editorId }); // b@test's private session: waiting
    const windows = await source({ kind: 'upload' });
    await extraction(windows, 'queued', 0);
    await extraction(windows, 'queued', 1); // two windows, one source
    await extraction(await source(), 'submitted');
    await extraction(await source(), 'extracted'); // its candidates wait for the merge job
    await extraction(await source(), 'done');
    await source({ createdAt: new Date(Date.now() - 2 * 3_600_000) }); // before switch-on
    await source({ kind: 'agent_save' });
    await source({ kind: 'import' });
    await source({ folder: await deletedFolder() }); // the tick never takes it (sourceIsLive)
    expect((await status()).sourcesWaiting).toBe(5);
    // The admin cannot read b@test's private session, and it still counts.
    const seen = await withPrincipal(fx.app, fx.asAdmin, (tx) =>
      tx.execute(sql`select id from source_items where id = ${privateOne}`),
    );
    expect(seen).toHaveLength(0);
    // Off: only what already has a queued, submitted or extracted row waits.
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.workspaceId}`,
    );
    expect((await status()).sourcesWaiting).toBe(3);
  });

  it("counts the loop's memories this month, private ones too, and nobody else's", async () => {
    await memory();
    const privateOne = await memory({ folder: null, owner: fx.editorId });
    await memory({ createdAt: lastMonth() });
    await memory({ author: fx.adminId });
    expect((await status()).memoriesThisMonth).toBe(2);
    const seen = await withPrincipal(fx.app, fx.asAdmin, (tx) =>
      tx.execute(sql`select id from memories where id = ${privateOne}`),
    );
    expect(seen).toHaveLength(0); // hidden from the admin, counted all the same
  });

  it("counts the loop's pending proposals and those applied this month, private ones too, and lists none", async () => {
    const ids = [
      await improvement(),
      await improvement({ privateTo: fx.editorId }),
      await improvement({ status: 'accepted', decidedAt: new Date() }),
      await improvement({ status: 'accepted', decidedAt: lastMonth() }),
      await improvement({ status: 'dismissed', decidedAt: new Date() }),
      await improvement({ status: 'superseded' }),
      await improvement({ proposedBy: fx.adminId }),
    ];
    const found = await status();
    expect(found.proposals).toEqual({
      pending: 2,
      applied: 1,
      deferred: 0,
      dropped: 0,
      deferredByReason: {},
    });
    const text = JSON.stringify(found);
    for (const id of [...ids, fx.editorId, fileId]) expect(text).not.toContain(id);
  });

  it('counts the changes the gate holds now and those it dropped this month, private ones too, whoever proposed them, and lists none (S-tier D1)', async () => {
    const ids = [
      await improvement({ status: 'deferred', deferredReason: 'uncalibrated' }),
      await improvement({
        status: 'deferred',
        privateTo: fx.editorId,
        deferredReason: 'uncalibrated',
      }),
      // An old pending row of a person that the gate kept (task 06): only the gate writes deferred.
      // No reason yet: no check reached it, so it counts as gate (task 132).
      await improvement({ status: 'deferred', proposedBy: fx.adminId }),
      await improvement({ status: 'dropped', decidedAt: new Date() }),
      await improvement({ status: 'dropped', decidedAt: new Date(), privateTo: fx.editorId }),
      await improvement({ status: 'dropped', decidedAt: lastMonth() }),
      await improvement(), // pending: a folder an admin set to review
    ];
    const found = await status();
    expect(found.proposals).toEqual({
      pending: 1,
      applied: 0,
      deferred: 3,
      dropped: 2,
      deferredByReason: { uncalibrated: 2, gate: 1 },
    });
    const text = JSON.stringify(found);
    for (const id of [...ids, fx.editorId, fileId]) expect(text).not.toContain(id);
    const seen = await withPrincipal(fx.app, fx.asAdmin, (tx) =>
      tx.execute(sql`select id from improvements where id = ${ids[1]}`),
    );
    expect(seen).toHaveLength(0); // hidden from the admin, counted all the same
  });

  it('says paused: cap over the cap, endpoint after endpoint trouble, and nothing when off', async () => {
    await usageRow(new Date(), fx.workspaceId, {
      chars: 0,
      input: 0,
      cached: 0,
      output: 0,
      cost: 5_000_000,
    });
    expect((await status()).paused).toBe('cap'); // the stored reason is still null
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1000, paused_reason = 'cap' where workspace_id = ${fx.workspaceId}`,
    );
    expect((await status()).paused).toBeNull(); // the cap was raised: no job has to run first
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'endpoint' where workspace_id = ${fx.workspaceId}`,
    );
    expect((await status()).paused).toBe('endpoint');
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.workspaceId}`,
    );
    expect(await status()).toMatchObject({ enabled: false, paused: null });
  });

  it('takes lastRun from the latest first pass or old-sources run of its own workspace, with its own count', async () => {
    expect((await status()).lastRun).toBeNull();
    // Task 09 records { queued, since }; task 24 records { groups, memories } (its R4).
    await runEvent('loop.old_sources', { queued: 4, since: '2026-11-01' });
    expect((await status()).lastRun).toMatchObject({ kind: 'old_sources', queued: 4 });
    await runEvent('loop.first_pass', { groups: 3, memories: 40 });
    await runEvent('loop.run', { queued: 99 });
    await runEvent('loop.old_sources', { queued: 50 }, fx.otherWorkspaceId);
    await runEvent('loop.old_sources', { queued: 60 }, fx.workspaceId, 'denied');
    const found = (await status()).lastRun;
    expect(found).toMatchObject({ kind: 'first_pass', queued: 3 });
    expect(found?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.now() - Date.parse(found?.at ?? '')).toBeLessThan(60_000);
    // A run that queued nothing is still the last run, and a first pass never reads `queued`.
    await runEvent('loop.first_pass', { queued: 7, memories: 0 });
    expect((await status()).lastRun).toMatchObject({ kind: 'first_pass', queued: 0 });
    await runEvent('loop.old_sources', { queued: 0, since: '2026-11-01' });
    expect((await status()).lastRun).toMatchObject({ kind: 'old_sources', queued: 0 });
  });

  it('says to the admin pages what GET loop/status says of learning, and counts nothing for it', async () => {
    const both = async () => {
      const { enabled, paused, usage } = await status();
      const state = await getLearningState(fx.ctx, fx.asAdmin);
      const { costCents, inFlightCents } = usage;
      expect(state).toEqual({ enabled, paused, costCents, inFlightCents });
      return state;
    };
    const set = (change: ReturnType<typeof sql>) =>
      fx.admin.execute(
        sql`update loop_settings set ${change} where workspace_id = ${fx.workspaceId}`,
      );
    expect(await both()).toEqual({ enabled: true, paused: null, costCents: 0, inFlightCents: 0 });
    await set(sql`paused_reason = 'endpoint'`);
    expect(await both()).toMatchObject({ paused: 'endpoint' });
    await fx.admin.execute(sql`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                               cached_tokens, output_tokens, cost_microusd, batch, at)
      values (${fx.workspaceId}, 'extract', 'fake', 'fake', 1, 1, 0, 1, 5000000, false, now())`);
    expect(await both()).toMatchObject({ paused: 'cap', costCents: 500 });
    await set(sql`enabled = false`);
    expect(await both()).toMatchObject({ enabled: false, paused: null });

    // Every session, window and memory was read for the counts these pages do not show (DEV-32571).
    const sent: string[] = [];
    const options = fx.ctx.db.$client.options as { debug?: unknown };
    options.debug = (_: number, text: string) => sent.push(text);
    await getLearningState(fx.ctx, fx.asAdmin).finally(() => {
      options.debug = false;
    });
    expect(sent.join('\n')).toContain('loop_settings');
    expect(sent.join('\n')).not.toMatch(/_counts\(|memories|source_items|extractions/);
  });

  it('gives the learning state to nobody but a workspace admin who is a person', async () => {
    for (const caller of [fx.asEditor, fx.asAdminsAgent]) {
      await expect(getLearningState(fx.ctx, caller)).rejects.toMatchObject({ code: 'forbidden' });
    }
  });

  it('records loop.status.read with no text', async () => {
    await status();
    const [event] = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      detail: Record<string, unknown>;
    }>(
      sql`select actor_principal_id, resource_kind, detail from audit_events
          where workspace_id = ${fx.workspaceId} and action = 'loop.status.read' order by seq desc limit 1`,
    );
    expect(event).toMatchObject({ actor_principal_id: fx.adminId, resource_kind: 'workspace' });
    expect(Object.keys(event?.detail ?? {}).sort()).toEqual(['enabled', 'paused']);
  });

  it('refuses the count functions to anyone but a workspace admin, and to the loop role', async () => {
    for (const fn of [
      'loop_status_counts(now())',
      'loop_gate_counts(now())',
      'loop_deferred_counts()',
    ]) {
      const call = sql.raw(`select * from ${fn}`);
      const counts = (caller: typeof fx.asAdmin) =>
        withPrincipal(fx.app, caller, (tx) => tx.execute(call)).then(
          () => 'ok',
          (error) => pgErrorCode(error),
        );
      expect(await counts(fx.asEditor), fn).toBe('OB403');
      expect(await counts(fx.asAdminsAgent), fn).toBe('OB403');
      expect(await counts(fx.asAdmin), fn).toBe('ok');
      const asLoop = await withLoop(fx.deps.db, fx.workspaceId, (tx) => tx.execute(call)).then(
        () => 'ok',
        (error) => pgErrorCode(error),
      );
      expect(asLoop, fn).toBe('42501'); // granted to onebrain_app only
    }
  });
});
