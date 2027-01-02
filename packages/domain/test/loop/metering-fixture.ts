import type { ModelEndpoint } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { loopFixture } from './helpers.ts';

/** The one endpoint of these tests. Prices are USD per million tokens. */
export const FAKE_ENTRY: ModelEndpoint = {
  name: 'fake',
  url: 'http://127.0.0.1:9/v1', // never opened: deps.provider is the in-process fake
  shape: 'openai',
  model: 'fake-model',
  keyEnv: 'FAKE_MODEL_KEY', // loopFixture() sets it, built at run time
  batch: 'none',
  prices: { input: 0.3, cachedInput: 0.03, output: 1.2, batchFactor: 0.5 },
};

export type MeteringFixture = Awaited<ReturnType<typeof meteringFixture>>;

/**
 * loopFixture() with FAKE_ENTRY as the server's only endpoint: workspaces kenso and other; in kenso
 * admin@test, the editors a@test and b@test, and the loop on in direct mode with a cap of 500 cents
 * since an hour ago, with its one-brain agent. Adds an agent owned by the admin, and two helpers.
 */
export async function meteringFixture() {
  const fx = await loopFixture({ env: { MODEL_ENDPOINTS: JSON.stringify([FAKE_ENTRY]) } });
  const workspaceId = fx.kenso;
  await fx.admin.execute(
    sql`update loop_settings set enabled_at = now() - interval '1 hour' where workspace_id = ${workspaceId}`,
  );
  const { id: ownedAgentId } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${workspaceId}, 'user', ${fx.adminId}) returning id`);
  const asAdminsAgent: Caller = {
    ...fx.asAdmin,
    principalId: ownedAgentId,
    kind: 'agent',
    displayName: 'admin-claude',
    email: null,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
  };

  /** One model_usage row written as the database owner: a test's way of saying "this much was spent". */
  const spend = (costMicroUsd: number, at = new Date(), ws = workspaceId) =>
    fx.admin.execute(sql`insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read,
        input_tokens, cached_tokens, output_tokens, cost_microusd, batch, at)
      values (${ws}, 'extract', 'fake', 'fake-model', 0, 0, 0, 0, ${costMicroUsd}, false, ${at.toISOString()}::timestamptz)`);
  const settings = () =>
    fx.one<{
      enabled: boolean;
      monthly_cap_cents: number | null;
      paused_reason: string | null;
      updated_at: Date;
    }>(
      sql`select enabled, monthly_cap_cents, paused_reason, updated_at from loop_settings where workspace_id = ${workspaceId}`,
    );

  return {
    ...fx,
    app: fx.ctx.db, // onebrain_app: getLoopStatus and core's saves
    fake: fx.provider,
    workspaceId,
    otherWorkspaceId: fx.other,
    editorId: fx.b,
    asEditor: fx.asB,
    agentId: await fx.agentId(),
    asAdminsAgent,
    spend,
    settings,
  };
}
