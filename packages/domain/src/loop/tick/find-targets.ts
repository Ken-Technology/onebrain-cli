import { memories, memoryTargets, withLoop } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import type { LoopDeps } from '../../types.ts';
import { type LoopState, loopCaller } from '../guard.ts';
import { DRAFTABLE, SINCE_FIRST_ON } from '../propose/select.ts';
import { embeddingModel, targetsFor } from '../targets.ts';

/** The most memories one tick looks at in a workspace. */
const TARGETS_PER_TICK = 200;

/** A memory the loop may look at: unreviewed or accepted, not retired, not in a deleted folder (as the chunk job says). */
const LIVE = sql`m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
  and (m.folder_node_id is null or exists (
        select 1 from nodes f
        where f.workspace_id = m.workspace_id and f.id = m.folder_node_id and f.deleted_at is null))`;

/**
 * The tick's second step. For up to 200 memories created since the loop was first switched on, or
 * checked since then (SINCE_FIRST_ON: a memory saved while the loop was off is looked at once it is
 * on again; older ones are the first pass's, except one the first pass skipped while it waited for
 * its check) that the loop may draft from (DRAFTABLE: a memory that waits for its check is looked
 * at once it is checked; tier 6 and contradicted ones never are),
 * oldest first, records the files and skills each one bears on (targetsFor) as waiting
 * memory_targets rows, and marks the memory looked at (targeted_at), found or not. A memory whose
 * chunk has no vector of the workspace's current model yet waits for a later tick, and while the
 * workspace re-embeds nothing is looked at. One short transaction per memory, each ending with its
 * loop.targets event. Calls no model. Returns the number of memories looked at.
 */
export async function findTargets(deps: LoopDeps, state: LoopState): Promise<number> {
  const workspaceId = state.workspaceId;
  // Ids only, so the list records no audit event; each look below records one.
  const ids = await withLoop(deps.db, workspaceId, async (tx) => {
    const model = await embeddingModel(tx, deps.env);
    if (model.reindexing) return [];
    const rows = await tx.execute<{ id: string }>(sql`
      select m.id from memories m
      where m.workspace_id = ${workspaceId} and m.targeted_at is null
        and ${SINCE_FIRST_ON(state)}
        and ${LIVE} and ${DRAFTABLE}
        and exists (
          select 1 from chunks c
          join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
          where c.workspace_id = m.workspace_id and c.owner_kind = 'memory' and c.owner_id = m.id
            and e.model_id = ${model.modelId} and e.embedding is not null)
      order by m.created_at, m.id
      limit ${TARGETS_PER_TICK}`);
    return rows.map((row) => row.id);
  });
  let looked = 0;
  for (const memoryId of ids) {
    if (await lookAt(deps, workspaceId, memoryId)) looked += 1;
  }
  return looked;
}

/**
 * One memory, in its own transaction, with the memory's row locked: false when another tick looked
 * at it first or it is no longer live. Rows that are already there stay as they are.
 */
async function lookAt(deps: LoopDeps, workspaceId: string, memoryId: string): Promise<boolean> {
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    // The person a private memory belongs to: its owner, or the owner of the me/ folder it is in,
    // as saveLoopMemory names them in on_behalf_of.
    const [memory] = await tx.execute<{ on_behalf_of: string | null }>(sql`
      select coalesce(m.owner_principal_id, p.owner_principal_id) as on_behalf_of
      from memories m
      left join nodes p
        on p.workspace_id = m.workspace_id and p.id = m.folder_node_id and p.visibility = 'private'
      where m.workspace_id = ${workspaceId} and m.id = ${memoryId} and m.targeted_at is null and ${LIVE}
      for update of m`);
    if (!memory) return false;
    const found = await targetsFor(tx, deps, memoryId);
    const now = deps.now();
    if (found.length > 0) {
      await tx
        .insert(memoryTargets)
        .values(
          found.map((target) => ({
            workspaceId,
            memoryId,
            nodeId: target.nodeId,
            score: target.score,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing();
    }
    await tx
      .update(memories)
      .set({ targetedAt: now })
      .where(and(eq(memories.workspaceId, workspaceId), eq(memories.id, memoryId)));
    await recordAudit(tx, loopCaller(workspaceId, agentId, memory.on_behalf_of), {
      action: 'loop.targets',
      resourceKind: 'memory',
      resourceId: memoryId,
      detail: { targets: found.length },
    });
    return true;
  });
}
