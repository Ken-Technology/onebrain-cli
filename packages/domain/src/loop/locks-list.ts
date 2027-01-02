import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx, LoopLockEntry } from '../types.ts';

/** Locks are set by hand, one at a time; a workspace never comes near this. */
const MAX_LOCKS = 1_000;

type Row = {
  path: string;
  created_at: string | Date;
  locked_by: string;
  display_name: string | null;
};

/**
 * GET loop/locks: every file and folder an admin locked for the learning loop, by path, with when
 * and by whom. Admins who are people only, like the rest of loop/. Read in the admin's own
 * transaction: nodes_app hides a node the admin cannot read, so a lock on another person's private
 * file is not listed, as if it did not exist. A deleted node's lock is not listed either. The path
 * is the node's path now (a lock is keyed by node id and follows a move), the one DELETE
 * loop/locks?path= takes. A locker who is gone is named 'unknown', as the audit log does.
 */
export async function listLoopLocks(ctx: Ctx, caller: Caller): Promise<{ data: LoopLockEntry[] }> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<Row>(sql`
      select n.path, l.created_at, l.locked_by, p.display_name
        from loop_locks l
        join nodes n on n.workspace_id = l.workspace_id and n.id = l.node_id
        left join principals p on p.id = l.locked_by
       where l.workspace_id = ${caller.workspaceId} and n.deleted_at is null
       order by n.path
       limit ${MAX_LOCKS}`);
    const data = rows.map((row) => ({
      path: row.path,
      lockedAt: new Date(row.created_at).toISOString(),
      lockedBy: { id: row.locked_by, displayName: row.display_name ?? 'unknown' },
    }));
    await recordAudit(tx, caller, {
      action: 'loop.locks.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { count: data.length },
    });
    return { data };
  });
}
