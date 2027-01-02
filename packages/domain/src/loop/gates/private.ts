import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { dropImprovement, type GateStep } from '../gate-write.ts';
import { inOwnersSpace } from './private-apply.ts';
import { gateSkill } from './skill.ts';

/**
 * The gate for a change drawn from one person's private memories (S-tier D4). On a file in its
 * owner's private space it goes on to the verifier (continue), and applyGated applies it there
 * (mayApplyPrivate); a file of the owner's own skill first takes gateSkill (D2), outside this
 * transaction. On any other file it is dropped as writers, before any model call: a private
 * memory never folds into a shared file. A proposal its owner shared (sharedBy) is a person's ask;
 * gateImprovement has already skipped it. A private row the loop did not make is not this gate's.
 */
export const gatePrivate: GateStep = async (deps, workspaceId, loaded) => {
  if (!loaded.byLoop || loaded.sharedBy !== null) return 'skipped';
  type Decided = 'skipped' | 'dropped' | 'continue';
  const decided = await withLoop(deps.db, workspaceId, async (tx, agentId): Promise<Decided> => {
    // Locked before it decides, the file and then the row as a share or a dismiss takes them
    // (hooks/private-accept.ts): a row shared or closed since the tick read it is left alone.
    await tx.execute(
      sql`select id from nodes where workspace_id = ${workspaceId} and id = ${loaded.nodeId} for update`,
    );
    const [now] = await tx.execute<{ shared_by: string | null; status: string }>(sql`
      select shared_by, status from improvements
      where workspace_id = ${workspaceId} and id = ${loaded.improvementId} for update`);
    if (!now || now.shared_by !== null || !['pending', 'deferred'].includes(now.status)) {
      return 'skipped';
    }
    if (await inOwnersSpace(tx, loaded.improvementId)) return 'continue';
    await dropImprovement(tx, deps, agentId, loaded.improvementId, 'writers');
    return 'dropped';
  });
  if (decided !== 'continue') return decided;
  return loaded.inSkill ? gateSkill(deps, workspaceId, loaded) : 'continue';
};

/**
 * The status a private proposal of the loop is created with (createLoopImprovement): deferred, so
 * the gate settles it and no private proposal waits for its owner (D4).
 */
export function privateStatus(): 'pending' | 'deferred' {
  return 'deferred';
}
