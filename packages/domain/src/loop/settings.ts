import type { Env } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError, fromDatabaseError, pgErrorCode } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import {
  findEndpoint,
  listEndpoints,
  publicEndpoint,
  refusedEndpoint,
  serverKey,
} from '../models/endpoints.ts';
import type { Ctx, LoopSettings, LoopSettingsInput } from '../types.ts';
import { isCalibrated } from '../verify/calibration.ts';

const KEY_COLUMN = 'loop_settings.key_enc';
const MAX_CAP_CENTS = 10_000_000;
type Row = {
  enabled: boolean;
  mode: 'batch' | 'direct';
  endpoint: string | null;
  key_enc: Buffer | null;
  monthly_cap_cents: number | null;
  paused_reason: 'cap' | 'endpoint' | null;
  enabled_at: string | Date | null;
};
const COLUMNS = sql`enabled, mode, endpoint, key_enc, monthly_cap_cents, paused_reason, enabled_at`;
type ModelEnv = Pick<Env, 'MODEL_ENDPOINTS' | 'MODEL_DEFAULT' | 'MODEL_ALLOW_OPENAI_ANTHROPIC'>;

async function readRow(tx: Tx, workspaceId: string, lock = false): Promise<Row | undefined> {
  const rows = await tx.execute<Row>(sql`
    select ${COLUMNS} from loop_settings
    where workspace_id = ${workspaceId} ${lock ? sql`for update` : sql``}`);
  return rows[0];
}

/**
 * What the API shows: no row means off. Never the key, never a server key. Each endpoint's
 * verifierCalibrated is read in the caller's transaction (isCalibrated).
 */
async function toSettings(tx: Tx, row: Row | undefined, env: Env): Promise<LoopSettings> {
  const endpoints = [];
  for (const endpoint of listEndpoints(env)) {
    endpoints.push(publicEndpoint(endpoint, await isCalibrated({ db: tx, env }, endpoint.name)));
  }
  return {
    enabled: row?.enabled ?? false,
    mode: row?.mode ?? 'batch',
    endpoint: row?.endpoint ?? null,
    hasKey: (row?.key_enc ?? null) !== null,
    monthlyCapCents: row?.monthly_cap_cents ?? null,
    pausedReason: row?.paused_reason ?? null,
    endpoints,
    defaultChain: env.MODEL_DEFAULT,
  };
}

/**
 * Whether a call could be made at all: the named endpoint with the workspace's or the server's key,
 * or any default-chain entry with a server key. Never one refusedEndpoint refuses.
 */
function usable(env: ModelEnv, endpoint: string | null, hasOwnKey: boolean): boolean {
  const withKey = (name: string, own: boolean) => {
    const entry = findEndpoint(env, name);
    if (entry === undefined || refusedEndpoint(env, entry)) return false;
    return own || serverKey(entry) !== undefined;
  };
  return endpoint !== null
    ? withKey(endpoint, hasOwnKey)
    : env.MODEL_DEFAULT.some((name) => withKey(name, false));
}

/**
 * 409 while the workspace has batches at the provider: a new endpoint or key could not read them, so
 * their items would be paid for again. Wait, or switch the loop off, which cancels them (batches.ts).
 * A batch counts from when it is written down, under the settings row lock this save holds, so none
 * is submitted with an endpoint or key being changed.
 */
async function refuseWithBatchesInFlight(tx: Tx, workspaceId: string): Promise<void> {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from loop_batches
    where workspace_id = ${workspaceId} and state = 'submitted'`);
  const n = row?.n ?? 0;
  if (n === 0) return;
  const [these, end, them] =
    n === 1 ? ['1 batch is', 'it ends', 'it'] : [`${n} batches are`, 'they end', 'them'];
  throw new DomainError(
    'conflict',
    `${these} still running at the model provider with this endpoint and key. Wait until ${end} (within 24 hours), or switch the loop off (onebrain admin loop off), which cancels ${them} within about 20 minutes; then change the endpoint or key`,
  );
}

/** GET loop/settings: the workspace's loop settings, never its key. Admins who are people. */
export async function getLoopSettings(ctx: Ctx, caller: Caller): Promise<LoopSettings> {
  requireAdmin(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const settings = await toSettings(tx, await readRow(tx, caller.workspaceId), ctx.env);
    await recordAudit(tx, caller, {
      action: 'loop.settings.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { enabled: settings.enabled },
    });
    return settings;
  });
}

/**
 * PUT loop/settings. A field left out keeps its value. Switching on needs a cap and a reachable
 * endpoint, creates the one-brain agent and stamps enabled_at, so nothing captured before is read.
 * Every save that leaves the loop on ensures the agent. A string `key` sets the workspace's key for
 * the named endpoint, null clears it, and leaving it out keeps it only for the same endpoint, so a key
 * never goes to an endpoint it was not saved for. Changing `enabled`, the endpoint, the key or the cap
 * clears paused_reason. A save that keeps an endpoint pause keeps updated_at, from which the tick
 * counts its 30 minutes. Sends no job.
 */
export async function putLoopSettings(
  ctx: Ctx,
  caller: Caller,
  input: LoopSettingsInput,
): Promise<LoopSettings> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const before = await readRow(tx, caller.workspaceId, true);
    const enabled = input.enabled ?? before?.enabled ?? false;
    const mode = input.mode ?? before?.mode ?? 'batch';
    const endpoint = input.endpoint !== undefined ? input.endpoint : (before?.endpoint ?? null);
    const cap = input.monthlyCapCents ?? before?.monthly_cap_cents ?? null;
    if (cap !== null && (!Number.isInteger(cap) || cap < 0 || cap > MAX_CAP_CENTS)) {
      throw new DomainError(
        'invalid_request',
        `The monthly cap is a whole number of cents from 0 to ${MAX_CAP_CENTS}`,
      );
    }
    // Checked when the request names it, and whenever the loop ends up on: one taken off the list
    // since it was saved must not stop an admin from switching the loop off.
    if (
      endpoint !== null &&
      (input.endpoint !== undefined || enabled) &&
      !findEndpoint(ctx.env, endpoint)
    ) {
      throw new DomainError('invalid_request', "That endpoint is not on this server's list");
    }
    const key = input.key?.trim();
    let keyEnc: Buffer | null = null;
    if (key) {
      if (endpoint === null) {
        throw new DomainError(
          'invalid_request',
          'A key needs an endpoint: name the endpoint it is for',
        );
      }
      keyEnc = Buffer.from(
        await encryptField(tx, ctx, caller.workspaceId, KEY_COLUMN, caller.workspaceId, key),
      );
    } else if (input.key === undefined && endpoint !== null && before?.endpoint === endpoint) {
      keyEnc = before.key_enc;
    }
    // A batch in flight is polled, cancelled and cleaned up with the endpoint and key that sent it.
    if (endpoint !== (before?.endpoint ?? null) || keyEnc !== (before?.key_enc ?? null)) {
      await refuseWithBatchesInFlight(tx, caller.workspaceId);
    }
    if (enabled && cap === null) {
      throw new DomainError('invalid_request', 'Set a monthly cap to switch the loop on');
    }
    if (enabled && !usable(ctx.env, endpoint, keyEnc !== null)) {
      throw new DomainError('invalid_request', 'No model endpoint on this server has a key');
    }
    const turningOn = enabled && !(before?.enabled ?? false);
    const first = turningOn && (before?.enabled_at ?? null) === null;
    if (enabled) {
      try {
        // Creates the agent if the workspace has no live one, and the settings row (disabled) if missing. On
        // every save that leaves the loop on: without its agent the loop does nothing, and switching off and
        // on would move enabled_at past what was captured meanwhile. OB403 for a non-admin, 23505 when
        // another live agent holds the name.
        await tx.execute(sql`select ensure_loop_agent()`);
      } catch (error) {
        if (pgErrorCode(error) === '23505') {
          throw new DomainError(
            'conflict',
            'An agent named one-brain already exists in this workspace',
          );
        }
        throw fromDatabaseError(error) ?? error;
      }
    }
    // A key that was kept is the same buffer; a new one is new bytes even for the same key.
    const changed =
      enabled !== (before?.enabled ?? false) ||
      endpoint !== (before?.endpoint ?? null) ||
      cap !== (before?.monthly_cap_cents ?? null) ||
      keyEnc !== (before?.key_enc ?? null);
    // agent_id is not in the list, so the upsert never touches it. enabled_at moves only on a
    // switch-on; first_enabled_at is set at the first one and never moves again (the tick reads
    // memories from it, so loop off and on loses none). A row switched on before the column existed
    // keeps its enabled_at there.
    const switchedOn = turningOn ? sql`now()` : sql`null`;
    const rows = await tx.execute<Row>(sql`
      insert into loop_settings (workspace_id, enabled, mode, endpoint, key_enc, monthly_cap_cents, enabled_at, first_enabled_at)
      values (${caller.workspaceId}, ${enabled}, ${mode}, ${endpoint}, ${keyEnc}, ${cap}, ${switchedOn}, ${switchedOn})
      on conflict (workspace_id) do update set enabled = excluded.enabled, mode = excluded.mode,
        endpoint = excluded.endpoint, key_enc = excluded.key_enc, monthly_cap_cents = excluded.monthly_cap_cents,
        enabled_at = coalesce(excluded.enabled_at, loop_settings.enabled_at),
        first_enabled_at = coalesce(loop_settings.first_enabled_at, loop_settings.enabled_at, excluded.first_enabled_at),
        paused_reason = case when ${changed} then null else loop_settings.paused_reason end,
        updated_at = case when ${changed} or loop_settings.paused_reason is distinct from 'endpoint'
          then now() else loop_settings.updated_at end
      returning ${COLUMNS}`);
    const settings = await toSettings(tx, rows[0], ctx.env); // reads only: the event stays last
    await recordAudit(tx, caller, {
      action: 'loop.settings.write',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: {
        enabled,
        mode,
        endpoint,
        hasKey: keyEnc !== null,
        monthlyCapCents: cap,
        firstRun: first,
      },
    });
    return settings;
  });
}
