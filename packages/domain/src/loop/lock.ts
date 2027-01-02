import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, NodeRow } from '../types.ts';

/** A file or a folder the learning loop keeps away from (packages/db/sql/87-loop-lock.sql). */
export type LoopLock = { path: string; nodeId: string; lockedAt: string };

const NOT_LOCKED =
  'That path is not locked for the loop. A lock on a folder above it is lifted at that folder';

/** The node at `path` as the admin sees it: 400 for the root, 404 for one they cannot see or that is not there. */
async function nodeAt(tx: Tx, caller: Caller, path: string): Promise<NodeRow> {
  const normalized = normalizePath(path);
  if (normalized === '') {
    throw new DomainError('invalid_request', 'Name a file or a folder');
  }
  const node = await findNode(tx, caller, normalized);
  if (!node) throw new DomainError('not_found', 'Not found');
  return node;
}

/**
 * POST loop/locks: an admin locks a file or a folder for the loop. On it and on everything under
 * it the loop records no target, drafts nothing, and supersedes its pending proposals at its next
 * tick (settleProposals). Locking a locked node changes nothing and answers the lock as it is.
 * Admins who are people only; it works whether the loop is on or off.
 */
export async function lockForLoop(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<LoopLock> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await nodeAt(tx, caller, input.path);
    // loop_locks_app lets a workspace admin add a lock in their own name, and nobody else.
    const added = await tx.execute<{ created_at: string | Date }>(sql`
      insert into loop_locks (workspace_id, node_id, locked_by)
      values (${caller.workspaceId}, ${node.id}, ${caller.principalId})
      on conflict (workspace_id, node_id) do nothing
      returning created_at`);
    const [row] =
      added.length > 0
        ? added
        : await tx.execute<{ created_at: string | Date }>(sql`
            select created_at from loop_locks
            where workspace_id = ${caller.workspaceId} and node_id = ${node.id}`);
    if (!row) throw new Error('loop_locks: the lock just added or found is not there');
    await recordAudit(tx, caller, {
      action: 'loop.lock',
      resourceKind: 'node',
      resourceId: node.id,
      detail: { nodeId: node.id, changed: added.length > 0 },
    });
    return { path: node.path, nodeId: node.id, lockedAt: new Date(row.created_at).toISOString() };
  });
}

/**
 * DELETE loop/locks?path=: an admin lifts the lock of a file or a folder. Memories that waited on
 * it go on waiting and are drafted by the normal path; memories the target search passed over
 * while it stood are looked at again at the next tick (loop_unlock). 404 when the node has no lock
 * of its own: a lock on a folder above it is lifted at that folder.
 */
export async function unlockForLoop(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<void> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  await withPrincipal(ctx.db, caller, async (tx) => {
    const node = await nodeAt(tx, caller, input.path);
    // A definer function: it also clears targeted_at of memories the admin may not read.
    const [row] = await tx.execute<{ opened: number | null }>(
      sql`select loop_unlock(${node.id}::uuid) as opened`,
    );
    if (row?.opened === null || row?.opened === undefined) {
      throw new DomainError('not_found', NOT_LOCKED);
    }
    await recordAudit(tx, caller, {
      action: 'loop.unlock',
      resourceKind: 'node',
      resourceId: node.id,
      detail: { nodeId: node.id, reopened: Number(row.opened) },
    });
  });
}
