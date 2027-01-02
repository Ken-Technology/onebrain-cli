import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { normalizePath } from '../tree/nodes.ts';

/**
 * The path prefixes a scoped search keeps (D20): the scope plus the workspace's globalPaths. Null means no
 * filter: no scope, an empty one, or one holding the root. globalPaths widen a given scope, never make one.
 */
export async function resolveScope(
  tx: Tx,
  workspaceId: string,
  scope?: string[],
): Promise<string[] | null> {
  if (!scope || scope.length === 0) return null;
  const given = scope.map((path) => normalizePath(path));
  if (given.includes('')) return null;
  const [row] = await tx.execute<{ paths: string[] }>(
    sql`select coalesce(global_paths, '{}') as paths from workspaces where id = ${workspaceId}`,
  );
  return [...new Set([...given, ...(row?.paths ?? [])])].sort();
}
