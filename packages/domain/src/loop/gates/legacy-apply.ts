import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { isUuid } from '../../improvements/shape.ts';
import type { LoopDeps } from '../../types.ts';
import type { ApplyHook } from '../propose/direct.ts';

/** What proposer_may_write answers (packages/db/sql/292-stier-proposer-may-write.sql). */
type ProposerState = 'ok' | 'paused' | 'gone';

/**
 * What the loop may do with a proposal it did not make (S-tier D1, task 06): a person's or an
 * agent's change that is still pending from before auto-apply, an agent's propose: true, or an
 * agent's or an AI client's write to a skill that waits deferred (files/put.ts; it reaches here only
 * through the skill gate, task 09). It is the loop's to settle only when it is open, nobody asked a
 * person to review it (asked_by and shared_by null), it is not private, and no folder above it is
 * set to review (the admin's choice); else skip. Then by its proposer (proposer_may_write, task
 * 114): apply while they may still write it (an agent only while it holds a key that is not
 * revoked, expired or paused, may write, and covers the file); drop otherwise (deleted, removed, a
 * viewer, an agent with no such key left, or whose keys are all paused), so a revoked or paused
 * key's queued writes never land and none waits for an admin: the guard that paused the key
 * (files/guard.ts) took it for a runaway. Matches on the status and the proposer, never on
 * deferred_reason, which a wait may have changed. Reads by the id, inside the gate's transaction (as the loop:
 * app_principal_id() is its agent); writes nothing.
 */
export async function legacyVerdict(
  tx: Tx,
  improvementId: string,
): Promise<'apply' | 'drop' | 'skip'> {
  if (!isUuid(improvementId)) return 'skip';
  const [row] = await tx.execute<{ open: boolean | null; proposer: ProposerState | null }>(sql`
    select i.status in ('pending', 'deferred')
           and i.proposed_by <> app_principal_id()
           and i.asked_by is null and i.shared_by is null and i.private_to is null
           and effective_write_policy_v2(i.node_id) <> 'review' as open,
           proposer_may_write(i.id) as proposer
    from improvements i where i.id = ${improvementId}`);
  if (row?.open !== true) return 'skip';
  if (row.proposer === 'ok') return 'apply';
  return row.proposer === null ? 'skip' : 'drop';
}

/**
 * Whether applyGated may apply a proposal the loop did not make: legacyVerdict says apply. No
 * leaves the row as it is; the legacy gate drops one whose proposer is gone. Every content check of
 * applyGated still runs after this.
 */
export const mayApplyLegacy: ApplyHook = async (tx: Tx, _deps: LoopDeps, improvementId: string) =>
  (await legacyVerdict(tx, improvementId)) === 'apply';
