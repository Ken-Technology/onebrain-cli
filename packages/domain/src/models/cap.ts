import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../types.ts';
import { findEndpoint } from './endpoints.ts';
import { LoopWait } from './errors.ts';
import { MICRO_USD_PER_CENT, monthUsage } from './usage.ts';

/** Whether a month's spend has reached the cap. No cap counts as 0: nothing may be spent. */
export function overCap(costMicroUsd: number, capCents: number | null): boolean {
  return costMicroUsd >= (capCents ?? 0) * MICRO_USD_PER_CENT;
}

/**
 * The estimate, in micro-dollars, of every batch submitted and not closed, also one written down with
 * no provider id yet. Closing records its usage in the same transaction, so a batch counts once.
 * Readable as onebrain_loop or an admin.
 */
export async function inFlightMicroUsd(tx: Tx, workspaceId: string): Promise<number> {
  const [row] = await tx.execute<{ total: string | number }>(sql`
    select coalesce(sum(estimate_microusd), 0) as total from loop_batches
    where workspace_id = ${workspaceId} and state = 'submitted'`);
  return Number(row?.total ?? 0); // a bigint sum arrives as a string
}

/** The room left under the cap in micro-dollars (roomLeft), and whether the workspace waits at it. */
export type CapRoom = { left: number; capPaused: boolean };

/**
 * The room left this UTC calendar month (by deps.now()) in micro-dollars: the cap less the spend and
 * the batches in flight; zero or less is none. With it, whether paused_reason is cap now, so settleCap
 * writes only a change. Only reads.
 */
export async function readRoom(tx: Tx, deps: LoopDeps, workspaceId: string): Promise<CapRoom> {
  const [settings] = await tx.execute<{
    monthly_cap_cents: number | null;
    paused_reason: string | null;
  }>(
    sql`select monthly_cap_cents, paused_reason from loop_settings where workspace_id = ${workspaceId}`,
  );
  const { costMicroUsd } = await monthUsage(tx, workspaceId, deps.now());
  return {
    left:
      (settings?.monthly_cap_cents ?? 0) * MICRO_USD_PER_CENT -
      costMicroUsd -
      (await inFlightMicroUsd(tx, workspaceId)),
    capPaused: settings?.paused_reason === 'cap',
  };
}

/**
 * readRoom's room alone. The batch job reads it under its lock on the settings row, so two runs
 * never fill the same room (loop/batches.ts).
 */
export async function roomLeft(tx: Tx, deps: LoopDeps, workspaceId: string): Promise<number> {
  return (await readRoom(tx, deps, workspaceId)).left;
}

/**
 * What a cap check makes of the room. No room, or less than `need`: paused_reason becomes cap, and
 * once committed LoopWait('cap') is thrown, so the job leaves its row and spends no retry. Room ends a
 * cap pause, never an endpoint pause. Only a change is written, in its own short transaction, so an
 * endpoint pause's start (updated_at) stays. No audit event: GET loop/status shows it. Returns the
 * room.
 */
export async function settleCap(
  deps: LoopDeps,
  workspaceId: string,
  room: CapRoom,
  need = 0,
): Promise<number> {
  const isOver = room.left <= 0 || room.left < need;
  if (isOver !== room.capPaused) {
    await withLoop(deps.db, workspaceId, (tx) =>
      tx.execute(
        isOver
          ? sql`update loop_settings set paused_reason = 'cap', updated_at = now()
              where workspace_id = ${workspaceId} and paused_reason is distinct from 'cap'`
          : sql`update loop_settings set paused_reason = null, updated_at = now()
              where workspace_id = ${workspaceId} and paused_reason = 'cap'`,
      ),
    );
  }
  if (isOver) throw new LoopWait('cap'); // after the commit, so the pause is saved
  return room.left;
}

/**
 * Before a call or a batch: readRoom read only, then settleCap. A job that read its state with `room`
 * checks with that read instead (assertCanCall).
 */
export async function assertUnderCap(
  deps: LoopDeps,
  workspaceId: string,
  need = 0,
): Promise<number> {
  const room = await withLoop(deps.db, workspaceId, (tx) => readRoom(tx, deps, workspaceId), {
    readOnly: true,
  });
  return settleCap(deps, workspaceId, room, need);
}

/**
 * Counts a batch's estimate as spent (cost, no tokens), in the transaction that closes it, when the
 * provider gave no word on the cost: it never got an id, or was given up without a call. It may have
 * run and been billed, and the cap must never be passed (as timeoutUsage for a direct call). Written
 * as is, also for an endpoint off the list, which recordUsage would count as 0.
 */
export async function recordEstimate(
  tx: Tx,
  deps: LoopDeps,
  row: {
    workspaceId: string;
    jobKind: 'extract' | 'draft';
    endpoint: string;
    charsRead: number;
    costMicroUsd: number;
  },
): Promise<void> {
  const model = findEndpoint(deps.env, row.endpoint)?.model ?? 'unknown';
  await tx.execute(sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${row.workspaceId}, ${row.jobKind}, ${row.endpoint}, ${model},
            ${Math.min(row.charsRead, 2_147_483_647)}, 0, 0, 0, ${row.costMicroUsd}, true,
            ${deps.now().toISOString()}::timestamptz)`);
}
