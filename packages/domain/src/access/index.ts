import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import { ownAccess } from './hints.ts';

export type AccessLevel = 'view' | 'edit' | 'manage';

/**
 * The caller's level on a node, or null when they cannot see it. A null node is the workspace
 * root, ranked by role alone. Postgres decides (node_access in packages/db/sql/30-access.sql), for
 * the caller withPrincipal named on the transaction.
 */
export async function accessLevel(tx: Tx, nodeId: string | null): Promise<AccessLevel | null> {
  const rows = await tx.execute<{ level: AccessLevel | null }>(
    sql`select node_access(${nodeId}::uuid) as level`,
  );
  return rows[0]?.level ?? null;
}

/**
 * Throws unless the caller may write the node or create under it: not_found when they cannot see it,
 * forbidden when they only read it. `null` is the root, which has no row; callers check the nearest existing
 * node first, and never call it under me/.
 */
export async function assertCanWrite(tx: Tx, caller: Caller, nodeId: string | null): Promise<void> {
  const level = await accessLevel(tx, nodeId);
  if (level === null) throw await hidden(tx, caller, nodeId, 'write');
  if (level === 'view') {
    throw new DomainError('forbidden', 'You can read this but not change it', {
      access: await ownAccess(tx, caller, nodeId, 'write'),
    });
  }
}

/** Throws unless the caller may change the node's access and grants. `null` is the root. */
export async function assertCanManage(
  tx: Tx,
  caller: Caller,
  nodeId: string | null,
): Promise<void> {
  const level = await accessLevel(tx, nodeId);
  if (level === null) throw await hidden(tx, caller, nodeId, 'manage');
  if (level !== 'manage') {
    throw new DomainError('forbidden', 'This change needs manage access', {
      access: await ownAccess(tx, caller, nodeId, 'manage'),
    });
  }
}

// A node the caller cannot see is not_found. The root always exists, so no level there is
// forbidden, with the caller's explanation.
async function hidden(
  tx: Tx,
  caller: Caller,
  nodeId: string | null,
  action: 'write' | 'manage',
): Promise<DomainError> {
  if (nodeId !== null) return new DomainError('not_found', 'Not found');
  return new DomainError('forbidden', 'You cannot change the top of this workspace', {
    access: await ownAccess(tx, caller, null, action),
  });
}

export * from './explain.ts';
export * from './history.ts';
export * from './readers.ts';
export * from './reviewers.ts';
export * from './write-policy.ts';
