import { log } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { pgErrorCode } from '../../errors.ts';
import type { LoopDeps } from '../../types.ts';
import { gateImprovement } from '../gate.ts';
import { privateStatus } from '../gates/private.ts';
import { reviewFolderStatus } from '../gates/review.ts';
import type { LoopState } from '../guard.ts';
import { thresholds } from '../thresholds.ts';

/**
 * How long one workspace's step may go on starting rows. The tick runs the workspaces one after
 * another and each gate can wait on the verifier, so a slow endpoint must not hold the others: once
 * this is spent the rows not reached wait for the next tick, in their place.
 */
export const SETTLE_BUDGET_MS = 60_000;

/**
 * The tick's step that settles what waits (S-tier D1, task 06). It is also D1's one-time job at
 * deploy: the first ticks after the deploy settle every old pending row, each row once. At most
 * settlePerTick rows a tick, never-gated first, then the oldest gated_at:
 * - every deferred row: the loop's (a batch's results arrive that way, never gated), and an
 *   agent's or an AI client's write to a skill only while no folder above it is set to review;
 * - the pending rows a gate would settle now: not private until privateStatus() answers deferred,
 *   and not in a folder an admin set to review unless the loop made it and reviewFolderStatus()
 *   answers deferred.
 * Never a person's ask (asked_by or shared_by set): a person asked a person for that review. Never
 * a row younger than two minutes that no gate has stamped: its writer may be gating it right now
 * (applyDraft in direct mode), and a second verifier call would be paid for nothing. A row whose
 * proposer may not write it now (a revoked, expired or paused key, an owner removed:
 * proposer_may_write, task 114) is picked, and its gate drops it with no skill check paid for
 * (gates/legacy.ts, dropGone): a paused key's writes do not wait for an admin to resume it.
 * Then gateImprovement on each, one at a time, outside any transaction. Each row is stamped
 * (gated_at) just before its gate, so one its gate skips goes to the back of the line, and one the
 * step never reached keeps its place. No row starts once budgetMs is spent, except the first, so
 * every tick moves the line on. An error on one row is logged by name and the rest go on. Queues
 * the chunk job of each change it applied. Returns how many rows it applied or dropped. Where the
 * loop is off the settle job runs it (settleEverywhere, task 134) with deps.whileOff, and then it
 * takes only the rows the loop did not make.
 */
export async function settleDeferred(
  deps: LoopDeps,
  state: Pick<LoopState, 'workspaceId'>,
  budgetMs = SETTLE_BUDGET_MS,
): Promise<number> {
  const started = Date.now();
  const t = thresholds(deps.env);
  const privateToo = privateStatus() === 'deferred';
  const reviewToo = reviewFolderStatus() === 'deferred';
  // While the loop is off (the settle job) only what others wrote: the loop's own proposals wait
  // for an admin to switch it back on.
  const othersOnly = deps.whileOff === true;
  const ws = state.workspaceId;
  const ids = await withLoop(deps.db, ws, async (tx) => {
    // As the loop: app_principal_id() is its agent.
    const rows = await tx.execute<{ id: string }>(sql`
      select i.id from improvements i
      where i.workspace_id = ${ws}
        and i.asked_by is null and i.shared_by is null
        and (not ${othersOnly} or i.proposed_by <> app_principal_id())
        and (i.gated_at is not null or i.created_at < now() - interval '2 minutes')
        and ((i.status = 'deferred'
              and (i.proposed_by = app_principal_id()
                   or effective_write_policy_v2(i.node_id) <> 'review'))
             or (i.status = 'pending'
                 and (i.private_to is null or ${privateToo})
                 and (effective_write_policy_v2(i.node_id) <> 'review'
                      or (${reviewToo} and i.proposed_by = app_principal_id()))))
      order by i.gated_at asc nulls first, i.created_at, i.id
      limit ${t.settlePerTick}`);
    return rows.map((row) => row.id);
  });
  let settled = 0;
  for (const [n, id] of ids.entries()) {
    if (n > 0 && Date.now() - started >= budgetMs) break;
    try {
      await withLoop(deps.db, ws, (tx) =>
        tx.execute(sql`
          update improvements set gated_at = now()
          where workspace_id = ${ws} and id = ${id} and status in ('pending', 'deferred')`),
      );
      const result = await gateImprovement(deps, ws, id);
      if (result === 'applied' || result === 'dropped') settled += 1;
      if (result === 'applied') await queueChunk(deps, ws, id);
    } catch (error) {
      // The error's name and SQLSTATE only: a database error's message holds the query's parameters.
      log.warn('Could not settle a change', {
        workspaceId: ws,
        improvementId: id,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return settled;
}

/** The applied change's new version is chunked after the gate's commit. A lost send is the sweep's. */
async function queueChunk(deps: LoopDeps, ws: string, improvementId: string): Promise<void> {
  try {
    const [version] = await withLoop(deps.db, ws, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions where workspace_id = ${ws} and improvement_id = ${improvementId}
        order by version desc limit 1`),
    );
    if (version) {
      await enqueueChunk(deps, { workspaceId: ws, ownerKind: 'file_version', ownerId: version.id });
    }
  } catch (error) {
    log.warn('Could not queue chunking', { workspaceId: ws, name: (error as Error).name });
  }
}
