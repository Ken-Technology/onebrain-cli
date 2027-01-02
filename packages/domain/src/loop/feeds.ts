import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/**
 * The access rule of the loop: which principals read a node, and what a memory may feed. Postgres
 * decides (packages/db/sql/73-readers-of.sql), for the workspace the transaction names and
 * whoever its caller is: call these inside withLoop or withPrincipal. The answers are ids and a
 * boolean for the loop's own checks. Never return them to a caller of the API.
 */

/**
 * The principals who can read the node through the API, sorted: the workspace's members, and
 * workspace-owned agents that hold a grant. An agent owned by a person reads as that person and
 * is not listed. Empty for a deleted node and for a node that is not in the workspace.
 */
export async function readersOf(tx: Tx, nodeId: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(
    sql`select r as id from unnest(readers_of(${nodeId}::uuid)) as r order by r`,
  );
  return Array.from(rows, (row) => row.id);
}

/**
 * Whether a memory in this place may feed a proposal for the target: every reader of the target
 * already reads the memory. `place` is the memory's own two columns: its folder, or with no folder
 * the person it is private to. A private memory feeds only its owner's private files.
 */
export async function mayFeed(
  tx: Tx,
  place: { folderNodeId: string | null; ownerPrincipalId: string | null },
  targetNodeId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ ok: boolean | null }>(
    sql`select may_feed(${place.folderNodeId}::uuid, ${place.ownerPrincipalId}::uuid, ${targetNodeId}::uuid) as ok`,
  );
  return rows[0]?.ok === true;
}
