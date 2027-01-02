import { loadEnv } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { loadLoopState } from '../../src/loop/guard.ts';
import { getLoopSettings, putLoopSettings } from '../../src/loop/settings.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// Built at run time: never a key-shaped literal in a file.
const OWN_KEY = ['workspace', 'model', 'key'].join('-');
const ON = { enabled: true, mode: 'direct', endpoint: 'fake', monthlyCapCents: 500 } as const;
const refused = (code: string, message?: string) =>
  expect.objectContaining(message ? { code, message } : { code });

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ on: false });
});
afterAll(() => fx?.close());

const row = () =>
  fx.one<
    | {
        enabled: boolean;
        enabled_at: Date | null;
        first_enabled_at: Date | null;
        agent_id: string | null;
        key_enc: Buffer | null;
      }
    | undefined
  >(
    sql`select enabled, enabled_at, first_enabled_at, agent_id, key_enc from loop_settings where workspace_id = ${fx.kenso}`,
  );
const audits = (action: string) =>
  fx.admin.execute<{ detail: Record<string, unknown>; actor_principal_id: string }>(
    sql`select detail, actor_principal_id from audit_events where workspace_id = ${fx.kenso} and action = ${action} order by seq`,
  );

describe('loop settings', () => {
  it('is off with no row, and lists the server endpoints without any key', async () => {
    const settings = await getLoopSettings(fx.ctx, fx.asAdmin);
    expect(settings).toEqual({
      enabled: false,
      mode: 'batch',
      endpoint: null,
      hasKey: false,
      monthlyCapCents: null,
      pausedReason: null,
      endpoints: [
        {
          name: 'fake',
          shape: 'openai',
          model: 'fake-model',
          batch: 'openai',
          hasServerKey: true,
          verifierCalibrated: false,
        },
        {
          name: 'fake-two',
          shape: 'openai',
          model: 'fake-model',
          batch: 'openai',
          hasServerKey: true,
          verifierCalibrated: false,
        },
      ],
      defaultChain: ['fake'],
    });
    expect(JSON.stringify(settings)).not.toContain(process.env.FAKE_MODEL_KEY as string);
    expect(await loadLoopState(fx.deps, fx.kenso)).toBeNull();
  });

  it('refuses everyone but an admin who is a person, and writes nothing', async () => {
    const adminsAgent = { ...fx.asAdmin, kind: 'agent' as const, ownerPrincipalId: fx.adminId };
    for (const caller of [fx.asA, adminsAgent]) {
      await expect(getLoopSettings(fx.ctx, caller)).rejects.toThrow(refused('forbidden'));
      await expect(putLoopSettings(fx.ctx, caller, ON)).rejects.toThrow(refused('forbidden'));
    }
    expect(await row()).toBeUndefined();
  });

  it('refuses switching on without a cap', async () => {
    await expect(
      putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true, endpoint: 'fake' }),
    ).rejects.toThrow(refused('invalid_request', 'Set a monthly cap to switch the loop on'));
  });

  it('refuses an endpoint the server does not list', async () => {
    await expect(
      putLoopSettings(fx.ctx, fx.asAdmin, { ...ON, endpoint: 'elsewhere' }),
    ).rejects.toThrow(refused('invalid_request', "That endpoint is not on this server's list"));
  });

  it('refuses switching on when no endpoint has a key, unless the workspace brings its own', async () => {
    const serverKey = process.env.FAKE_MODEL_KEY;
    delete process.env.FAKE_MODEL_KEY;
    try {
      const noKey = refused('invalid_request', 'No model endpoint on this server has a key');
      await expect(putLoopSettings(fx.ctx, fx.asAdmin, ON)).rejects.toThrow(noKey);
      await expect(putLoopSettings(fx.ctx, fx.asAdmin, { ...ON, endpoint: null })).rejects.toThrow(
        noKey,
      );
      expect((await row())?.enabled ?? false).toBe(false);
    } finally {
      process.env.FAKE_MODEL_KEY = serverKey;
    }
  });

  it('refuses a key with no endpoint named', async () => {
    await expect(
      putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: null, key: OWN_KEY }),
    ).rejects.toThrow(
      refused('invalid_request', 'A key needs an endpoint: name the endpoint it is for'),
    );
  });

  it('answers 409 when another agent is already named one-brain, and stays off', async () => {
    const { id } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind) values ('agent', 'one-brain', ${fx.kenso}, 'workspace') returning id`);
    await expect(putLoopSettings(fx.ctx, fx.asAdmin, ON)).rejects.toThrow(
      refused('conflict', 'An agent named one-brain already exists in this workspace'),
    );
    expect((await row())?.enabled ?? false).toBe(false);
    await fx.admin.execute(sql`update principals set deleted_at = now() where id = ${id}`);
  });

  it('the first switch-on creates the one-brain agent, stamps enabled_at and sends no job', async () => {
    fx.sent.length = 0;
    const saved = await putLoopSettings(fx.ctx, fx.asAdmin, ON);
    expect(saved).toMatchObject({
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      hasKey: false,
      monthlyCapCents: 500,
    });
    const stored = await row();
    expect(stored?.enabled_at).not.toBeNull();
    expect(stored?.first_enabled_at).toEqual(stored?.enabled_at); // the first switch-on stamps both
    const agent = await fx.one<{ kind: string; owner_kind: string; display_name: string }>(
      sql`select kind, owner_kind, display_name from principals where id = ${stored?.agent_id as string}`,
    );
    expect({ ...agent }).toEqual({
      kind: 'agent',
      owner_kind: 'workspace',
      display_name: 'one-brain',
    });
    expect(fx.sent).toEqual([]);
    expect(await loadLoopState(fx.deps, fx.kenso)).toMatchObject({
      workspaceId: fx.kenso,
      mode: 'direct',
      endpoint: 'fake',
      workspaceKey: null,
      capCents: 500,
      agentId: stored?.agent_id,
      enabledAt: new Date(stored?.enabled_at as Date),
      firstEnabledAt: new Date(stored?.first_enabled_at as Date),
    });
  });

  it('a later switch-on moves enabled_at, never first_enabled_at, keeps the agent and sends no job', async () => {
    const before = await row();
    fx.sent.length = 0;
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    expect(await loadLoopState(fx.deps, fx.kenso)).toBeNull();
    expect((await row())?.enabled_at).toEqual(before?.enabled_at); // switching off leaves it
    expect((await row())?.first_enabled_at).toEqual(before?.first_enabled_at); // and this
    await fx.admin.execute(
      sql`update loop_settings set enabled_at = enabled_at - interval '1 hour' where workspace_id = ${fx.kenso}`,
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true }); // the cap and the endpoint are saved
    const after = await row();
    expect(after?.agent_id).toBe(before?.agent_id);
    expect(new Date(after?.enabled_at as Date).getTime()).toBeGreaterThan(
      new Date(before?.enabled_at as Date).getTime() - 60_000,
    );
    expect(after?.first_enabled_at).toEqual(before?.first_enabled_at);
    expect(await loadLoopState(fx.deps, fx.kenso)).toMatchObject({
      enabledAt: new Date(after?.enabled_at as Date),
      firstEnabledAt: new Date(before?.first_enabled_at as Date),
    });
    expect(fx.sent).toEqual([]);
  });

  it('stores the key encrypted, never returns it, and keeps it only for the same endpoint', async () => {
    const saved = await putLoopSettings(fx.ctx, fx.asAdmin, { key: OWN_KEY });
    expect(saved.hasKey).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(OWN_KEY);
    const stored = (await row())?.key_enc as Buffer;
    expect(stored.includes(OWN_KEY)).toBe(false);
    expect(
      await fx.admin.transaction((tx) =>
        decryptField(tx, fx.ctx, fx.kenso, 'loop_settings.key_enc', fx.kenso, stored),
      ),
    ).toBe(OWN_KEY);
    // A loop job gets to know there is a key, and not the key: only a call asks for it.
    expect(await loadLoopState(fx.deps, fx.kenso)).toMatchObject({
      hasWorkspaceKey: true,
      workspaceKey: null,
    });
    expect(await loadLoopState(fx.deps, fx.kenso, { withKey: true })).toMatchObject({
      hasWorkspaceKey: true,
      workspaceKey: OWN_KEY,
    });

    // The same endpoint: kept. Another: dropped. Null: cleared.
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' })).hasKey).toBe(true);
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake-two' })).hasKey).toBe(
      false,
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake', key: OWN_KEY });
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { key: null })).hasKey).toBe(false);

    // U4 of the third review: the table refuses a key with no endpoint (loop_settings_key_check),
    // and no save ever asks for that. Taking the endpoint away takes its key with it.
    await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake', key: OWN_KEY });
    expect((await row())?.key_enc).not.toBeNull();
    expect(await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: null })).toMatchObject({
      endpoint: null,
      hasKey: false,
    });
    const endpointAndKey = () =>
      fx.one<{ endpoint: string | null; key_enc: Buffer | null }>(
        sql`select endpoint, key_enc from loop_settings where workspace_id = ${fx.kenso}`,
      );
    expect(await endpointAndKey()).toEqual({ endpoint: null, key_enc: null });
    // A key sent along with "no endpoint" is refused before anything is written.
    await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake', key: OWN_KEY });
    await expect(
      putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: null, key: OWN_KEY }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await endpointAndKey())?.endpoint).toBe('fake');
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { key: null })).hasKey).toBe(false);
  });

  it('records loop.settings.read and loop.settings.write, with no key in any detail', async () => {
    await getLoopSettings(fx.ctx, fx.asAdmin);
    expect((await audits('loop.settings.read')).length).toBeGreaterThan(0);
    const writes = await audits('loop.settings.write');
    expect(writes.at(-1)?.actor_principal_id).toBe(fx.adminId);
    expect(writes.at(-1)?.detail).toEqual({
      enabled: true,
      mode: 'batch',
      endpoint: 'fake',
      hasKey: false,
      monthlyCapCents: 500,
      firstRun: false,
    });
    const all = await fx.admin.execute<{ detail: unknown }>(
      sql`select detail from audit_events where workspace_id = ${fx.kenso}`,
    );
    expect(JSON.stringify(all)).not.toContain(OWN_KEY);
  });

  it('a save that leaves the loop on brings back a one-brain agent an admin deleted, and enabled_at stays', async () => {
    await putLoopSettings(fx.ctx, fx.asAdmin, ON);
    const before = await row();
    await fx.admin.execute(
      sql`update principals set deleted_at = now() where id = ${before?.agent_id as string}`,
    );
    expect(await loadLoopState(fx.deps, fx.kenso)).toBeNull();
    let missing = 0;
    await loadLoopState(fx.deps, fx.kenso, { onNoAgent: () => missing++ });
    expect(missing).toBe(1);

    fx.sent.length = 0;
    const saved = await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true });
    expect(saved.enabled).toBe(true);
    const after = await row();
    expect(after?.agent_id).not.toBe(before?.agent_id);
    expect(after?.enabled_at).toEqual(before?.enabled_at);
    const state = await loadLoopState(fx.deps, fx.kenso, { onNoAgent: () => missing++ });
    expect(state).not.toBeNull();
    expect(state?.agentId).toBe(after?.agent_id);
    expect(state?.enabledAt).toEqual(new Date(before?.enabled_at as Date));
    expect(missing).toBe(1);
    expect(fx.sent).toEqual([]); // not a first switch-on: no loop-run job

    // With its agent there, a save changes neither the agent nor enabled_at.
    await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' });
    expect(await row()).toMatchObject({ agent_id: after?.agent_id, enabled_at: after?.enabled_at });
    // A save that leaves the loop off creates no agent.
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    await fx.admin.execute(
      sql`update principals set deleted_at = now() where id = ${after?.agent_id as string}`,
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'direct' });
    const live = await fx.admin.execute(sql`
      select id from principals
      where workspace_id = ${fx.kenso} and kind = 'agent' and display_name = 'one-brain' and deleted_at is null`);
    expect(live).toHaveLength(0);
    await putLoopSettings(fx.ctx, fx.asAdmin, ON);
  });

  it('clears paused_reason when a save changes enabled, the endpoint, the key or the cap, and only then', async () => {
    await putLoopSettings(fx.ctx, fx.asAdmin, { ...ON, key: null });
    const pause = (reason: 'endpoint' | 'cap') =>
      fx.admin.execute(
        sql`update loop_settings set paused_reason = ${reason} where workspace_id = ${fx.kenso}`,
      );
    const paused = async () =>
      (
        await fx.one<{ paused_reason: string | null }>(
          sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`,
        )
      ).paused_reason;

    // Nothing the loop waits for changed: the mode, and values saved again as they are.
    await pause('endpoint');
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' })).pausedReason).toBe(
      'endpoint',
    );
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, ON)).pausedReason).toBe('endpoint');
    expect(await paused()).toBe('endpoint');

    for (const change of [
      { monthlyCapCents: 600 },
      { endpoint: 'fake-two' },
      { key: OWN_KEY },
      { key: null },
      { enabled: false },
      { enabled: true },
    ]) {
      await pause('endpoint');
      expect((await putLoopSettings(fx.ctx, fx.asAdmin, change)).pausedReason).toBeNull();
      expect(await paused()).toBeNull();
    }
    await pause('cap');
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { monthlyCapCents: 700 })).pausedReason).toBe(
      null,
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, ON);
  });

  it('loadLoopState is null once the saved endpoint left the server list, and when the workspace key is not active', async () => {
    const env = loadEnv({
      EMBEDDINGS: 'fake',
      MODEL_ALLOW_PRIVATE: 'true',
      MODEL_ENDPOINTS: JSON.stringify(
        fx.deps.env.MODEL_ENDPOINTS.filter((entry) => entry.name !== 'fake'),
      ),
    });
    expect(await loadLoopState({ ...fx.deps, env }, fx.kenso)).toBeNull();
    expect(await loadLoopState(fx.deps, fx.other)).toBeNull(); // never switched on: no agent
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
    );
    expect(await loadLoopState(fx.deps, fx.kenso)).toBeNull();
    await fx.admin.execute(
      sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
    );
    expect(await loadLoopState(fx.deps, fx.kenso)).not.toBeNull();
  });
});
