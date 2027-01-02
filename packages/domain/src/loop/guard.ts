import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, LoopNotReady, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { type CapRoom, readRoom } from '../models/cap.ts';
import { findEndpoint } from '../models/endpoints.ts';
import type { LoopDeps } from '../types.ts';

export type LoopState = {
  workspaceId: string;
  mode: 'batch' | 'direct';
  endpoint: string | null; // a name from MODEL_ENDPOINTS; null is the default chain
  hasWorkspaceKey: boolean; // the workspace saved its own key for `endpoint`
  // That key, decrypted, only when loadLoopState was asked for it with `withKey`; else null.
  workspaceKey: string | null;
  capCents: number;
  enabledAt: Date; // the latest switch-on: the line for sources and extractions
  // The first switch-on, never moved: the line for memories and memory_targets rows. An older row
  // that only has enabled_at gives that.
  firstEnabledAt: Date;
  agentId: string;
  // The room under the cap, read in the same transaction, only when loadLoopState was asked for it
  // with `room`: assertCanCall spends it on the one cap check it makes, and keeps no copy.
  room?: CapRoom;
  // `endpoint` is the server's MODEL_ACCESS_RULES and not the workspace's (models/chain.ts, statesFor).
  apart?: true;
};

const KEY_COLUMN = 'loop_settings.key_enc';

/**
 * The Caller core's helpers read (recordAudit, findLive) for a workspace's one-brain agent.
 * `onBehalfOf` is a private source's owner. Never passed to requireScope or an access check: the
 * loop's access is its role's policies.
 */
export function loopCaller(
  workspaceId: string,
  agentId: string,
  onBehalfOf: string | null = null,
): Caller {
  return {
    principalId: agentId,
    kind: 'agent',
    displayName: 'one-brain',
    email: null,
    workspaceId,
    workspaceSlug: '',
    role: null,
    ownerPrincipalId: onBehalfOf,
    actsAs: onBehalfOf ?? agentId,
    scopes: [],
    pathPrefix: null,
    via: 'worker',
    requestId: randomUUID(),
  };
}

/**
 * What a loop job needs first, or null when it must do nothing: the loop is off (or never on, so no
 * one-brain agent), the workspace key is not active, or the saved endpoint left the server's list.
 *
 * The workspace's model key is decrypted here and nowhere else, only with `withKey`, passed only by
 * code that sends it (models/call.ts, the batch job). Without it a state says `hasWorkspaceKey` and
 * cannot make a call: pickEndpoint answers null, never the server's key. It then decrypts and writes
 * nothing, so it runs read only, with no key lock or WAL flush. It reads settings, not content, so it
 * audits nothing.
 *
 * `whileOff` also answers while the loop is off, for the batch job to clean up what a switch-off left;
 * the settle job sets deps.whileOff instead, so its gates' verifier calls answer too. `offList` also
 * answers for an endpoint off the list, for the batch job to close its batches; nothing is sent.
 * `onNoAgent` is called when there is no live agent (the tick says so once). `room` also reads the
 * room under the cap (readRoom) in the same transaction, for assertCanCall.
 */
export async function loadLoopState(
  deps: LoopDeps,
  workspaceId: string,
  options: {
    withKey?: boolean;
    onNoAgent?: () => void;
    whileOff?: boolean;
    offList?: boolean;
    room?: boolean;
  } = {},
): Promise<LoopState | null> {
  try {
    const read = async (tx: Tx, agentId: string): Promise<LoopState | null> => {
      const [row] = await tx.execute<{
        enabled: boolean;
        mode: 'batch' | 'direct';
        endpoint: string | null;
        key_enc: Buffer | null;
        monthly_cap_cents: number | null;
        enabled_at: string | Date | null;
        first_enabled_at: string | Date | null;
        key_state: string | null;
      }>(sql`
        select s.enabled, s.mode, s.endpoint, s.key_enc, s.monthly_cap_cents, s.enabled_at,
               coalesce(s.first_enabled_at, s.enabled_at) as first_enabled_at, k.state as key_state
        from loop_settings s
        left join workspace_keys k on k.workspace_id = s.workspace_id
        where s.workspace_id = ${workspaceId}`);
      const whileOff = options.whileOff ?? deps.whileOff === true;
      if (!row || (!row.enabled && !whileOff) || row.key_state !== 'active') return null;
      if (row.monthly_cap_cents === null || row.enabled_at === null) return null;
      if (row.endpoint !== null && !findEndpoint(deps.env, row.endpoint)) {
        log.warn('The loop endpoint is not on the server list; nothing is sent', { workspaceId });
        if (!options.offList) return null;
      }
      return {
        workspaceId,
        mode: row.mode,
        endpoint: row.endpoint,
        hasWorkspaceKey: row.key_enc !== null,
        workspaceKey:
          options.withKey && row.key_enc
            ? await decryptField(tx, deps, workspaceId, KEY_COLUMN, workspaceId, row.key_enc)
            : null,
        capCents: row.monthly_cap_cents,
        enabledAt: new Date(row.enabled_at),
        firstEnabledAt: new Date(row.first_enabled_at ?? row.enabled_at),
        agentId,
        ...(options.room ? { room: await readRoom(tx, deps, workspaceId) } : {}),
      };
    };
    return await withLoop(deps.db, workspaceId, read, { readOnly: !options.withKey });
  } catch (error) {
    // No live one-brain agent (the loop was never switched on here), or a key that is not active
    // (revoked): the loop does nothing here, so a job returns instead of failing. Only the first is
    // a missing agent the tick should name.
    if (!(error instanceof LoopNotReady)) throw error;
    if (error.reason === 'no_agent') options.onNoAgent?.();
    return null;
  }
}
