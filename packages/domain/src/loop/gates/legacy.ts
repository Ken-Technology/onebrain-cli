import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { storedBody } from '../../files/untrusted.ts';
import { effectiveWritePolicy } from '../../improvements/policy.ts';
import { addsInstructions, detectInstructions } from '../../trust/detect.ts';
import type { GateDropReason, LoopDeps } from '../../types.ts';
import { dropImprovement, type GateStep } from '../gate-write.ts';
import { type ApplyRefusal, applyGated } from '../propose/direct.ts';
import { legacyVerdict } from './legacy-apply.ts';
import { privateStatus } from './private.ts';
import { reviewFolderStatus } from './review.ts';

/** As gate.ts's DROPS: not_found and not_open are not a drop (the row is gone or decided). */
const DROPS: Partial<Record<ApplyRefusal, GateDropReason>> = {
  writers: 'writers',
  link: 'link',
  large_deletion: 'large_deletion',
  evidence: 'evidence',
  moved: 'moved',
  private: 'writers',
  not_loop: 'writers',
  skill: 'skill_check',
};

/**
 * Drops a write the loop did not make whose proposer can no longer write it (legacyVerdict says
 * drop: task 114) as writers, the reason an apply gives a change its writers may not make, and
 * logs it (loop.drop). Then the empty file a new-file proposal made goes, as a dismiss removes it
 * (remove_dropped_empty_file, packages/db/sql/292-stier-proposer-may-write.sql).
 */
export async function dropGone(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
): Promise<void> {
  await dropImprovement(tx, deps, agentId, improvementId, 'writers');
  await tx.execute(sql`select remove_dropped_empty_file(${improvementId}::uuid)`);
}

/**
 * The gate for a pending row, and for any row the loop did not make (S-tier D1, task 06).
 * - The loop's pending proposal goes on to the verifier (continue), as a deferred one does. Not
 *   while it is private and privateStatus() still answers pending (task 08), nor while a folder
 *   above it is set to review and reviewFolderStatus() still answers pending (task 71): skipped.
 * - A person's or an agent's change has no evidence for a verifier to read: a pending one, or an
 *   AI client's write to a skill that waited deferred and that the skill gate (task 09) passed on
 *   after its script rule and skill check. Where legacyVerdict says apply it is applied as it
 *   stands when every content check passes (applyGated), else dropped with the refusal's reason.
 *   Where it says drop (its proposer may not write it now: a revoked or paused key, task 114) it is
 *   dropped (dropGone).
 *   A new body that adds instructions aimed at an AI to the body of its base version
 *   (addsInstructions, D43) is dropped as quarantine before any apply: every row here is an
 *   agent's or an AI client's write, the callers files/untrusted.ts refuses, since a person's own
 *   write in the app applies at once and their ask has asked_by set. No model call here. Where it
 *   says skip (an ask, a review folder, a private row), skipped.
 * The caller (gateImprovement) already skipped a row with asked_by or shared_by set.
 */
export const gateLegacy: GateStep = async (deps, workspaceId, loaded) => {
  if (loaded.byLoop) {
    if (loaded.status !== 'pending') return 'continue';
    if (loaded.privateTo !== null && privateStatus() !== 'deferred') return 'skipped';
    const policy = await withLoop(deps.db, workspaceId, (tx) =>
      effectiveWritePolicy(tx, loaded.nodeId),
    );
    return policy === 'review' && reviewFolderStatus() !== 'deferred' ? 'skipped' : 'continue';
  }
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    // The file, then the row, as core's accept takes them: a revoke that supersedes the row
    // (revokeKey) commits before the verdict reads it, or waits for this apply to commit.
    await tx.execute(sql`
      select id from nodes where workspace_id = ${workspaceId} and id = ${loaded.nodeId} for update`);
    await tx.execute(sql`
      select id from improvements
       where workspace_id = ${workspaceId} and id = ${loaded.improvementId} for update`);
    const verdict = await legacyVerdict(tx, loaded.improvementId);
    if (verdict === 'skip') return 'skipped';
    if (verdict === 'drop') {
      await dropGone(tx, deps, agentId, loaded.improvementId);
      return 'dropped';
    }
    // Text that carries instructions aimed at an AI is tier 6, never applied to a file (D43), as
    // putFile and publishSkill refuse it (files/untrusted.ts). Those check at write time only: a
    // row left pending from before is checked here, as quarantined text is dropped. Only what it
    // adds to its base version counts, as putFile reads it; the apply refuses any other base.
    if (
      detectInstructions(loaded.newBody) &&
      addsInstructions(
        await storedBody(tx, deps, workspaceId, loaded.nodeId, loaded.baseVersion),
        loaded.newBody,
      )
    ) {
      await dropImprovement(tx, deps, agentId, loaded.improvementId, 'quarantine');
      return 'dropped';
    }
    const applied = await applyGated(tx, deps, agentId, loaded.improvementId);
    if (applied.applied) return 'applied';
    const reason = DROPS[applied.reason];
    if (!reason) return 'skipped';
    await dropImprovement(tx, deps, agentId, loaded.improvementId, reason);
    return 'dropped';
  });
};
