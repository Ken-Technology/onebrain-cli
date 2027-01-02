import { type Caller, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanManage, assertCanWrite } from '../access/index.ts';
import { keyPaused, requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { countGuardEvent } from '../files/guard.ts';
import { requirePerson } from '../identity/roles.ts';
import { releaseSkillAfterDelete, skillIdAbove } from '../skills/index.ts';
import type { Ctx } from '../types.ts';
import { findNode, isPrivatePath, normalizePath } from './nodes.ts';
import { liveOwners, queueOwners } from './owners.ts';
import { assertNotRoot, refuseAgentInReview } from './paths.ts';

/**
 * Holds a folder and every live row under it, lowest id first as move_subtree does. A write into the folder
 * takes its parent row for key share, which the delete's update does not wait for, so without this a file
 * written meanwhile stayed live under a deleted folder. It locks again until a pass finds no more rows, as a
 * folder made meanwhile is under this one. Answers the count.
 */
async function holdSubtree(tx: Tx, workspaceId: string, nodeId: string): Promise<number> {
  for (let held = -1; ; ) {
    const [row] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n
        from (select 1 from nodes n
               where n.workspace_id = ${workspaceId} and n.deleted_at is null
                 and (n.id = ${nodeId} or n.ancestors @> array[${nodeId}]::uuid[])
               order by n.id
                 for update) s`);
    const found = row?.n ?? 0;
    if (found === held) {
      return found;
    }
    held = found;
  }
}

/**
 * DELETE nodes: soft-deletes the node and all below. A file needs edit; a folder or skill needs manage and a
 * person, never an agent. Under me/ no access is checked. The path is free again, a skill it sat in gets a
 * release, and the chunks of deleted files and folder memories are queued for removal.
 *
 * An agent key's file deletes count toward the large-deletion guard, and the 50th in 10 minutes or 1,000th in
 * 24 hours pauses the key instead: 403 key_paused, nothing removed. A folder's rows are held first
 * (holdSubtree), so a concurrent write is deleted with it or refused (409), and a folder another delete took
 * answers 404.
 */
export async function deleteNode(ctx: Ctx, caller: Caller, input: { path: string }): Promise<void> {
  requireScope(caller, 'write');
  const path = normalizePath(input.path);
  assertNotRoot(path);
  requirePath(caller, path);
  const result = await withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    if (!node) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    if (node.kind !== 'file') {
      requirePerson(caller);
    }
    if (!isPrivatePath(path)) {
      if (node.kind === 'file') {
        await assertCanWrite(tx, caller, node.id);
      } else {
        await assertCanManage(tx, caller, node.id);
      }
    }
    await refuseAgentInReview(tx, caller, node.id);
    // Every agent-key file delete counts toward the key's burst, after the checks and before anything is
    // removed; the one that would pause it is not applied and only the pause is committed. The count locks
    // the key row before the node, as putFile does, so a write and a delete by one key take turns.
    const counted = node.kind === 'file' && caller.kind === 'agent' && caller.keyId !== undefined;
    if (counted) {
      const pausedAt = await countGuardEvent(tx, caller);
      if (pausedAt) {
        return { pausedAt };
      }
    }
    // A file is one row, which the update below holds. A folder takes its rows first.
    if (node.kind !== 'file' && (await holdSubtree(tx, caller.workspaceId, node.id)) === 0) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    // Read before the delete: row-level security hides a deleted node and its versions.
    const skillId = await skillIdAbove(tx, caller.workspaceId, node.id);
    const owners = await liveOwners(tx, caller.workspaceId, node);
    const removed = await tx
      .update(nodes)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(nodes.workspaceId, caller.workspaceId), // ancestors has no foreign key; stay inside the workspace
          isNull(nodes.deletedAt),
          // Descendants share the node's visibility and, under me/, its owner.
          or(eq(nodes.id, node.id), sql`${node.id}::uuid = any(${nodes.ancestors})`),
        ),
      )
      .returning({ id: nodes.id });
    if (skillId) {
      await releaseSkillAfterDelete(tx, ctx, caller, skillId);
    }
    await recordAudit(tx, caller, {
      action: 'node.delete',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: {
        count: removed.length,
        ...(counted ? { guard: 'delete', keyId: caller.keyId } : {}),
      },
    });
    return { kind: node.kind, owners };
  });
  if (result.pausedAt !== undefined) {
    throw keyPaused(result.pausedAt);
  }
  await queueOwners(ctx, caller.workspaceId, result.kind, result.owners);
}
