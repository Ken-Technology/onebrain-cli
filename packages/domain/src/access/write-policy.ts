import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';

/**
 * The nearest folder's own policy decides, else `direct`. Postgres decides (effective_write_policy_v2)
 * outside the caller's row-level security, so a hidden folder still counts. effective_write_policy, whose
 * default is review, is left only for the older image of a deploy or rollback: never call it.
 */
export async function effectiveWritePolicy(tx: Tx, nodeId: string): Promise<'review' | 'direct'> {
  const [row] = await tx.execute<{ policy: string }>(
    sql`select effective_write_policy_v2(${nodeId}::uuid) as policy`,
  );
  return row?.policy === 'direct' ? 'direct' : 'review';
}

/**
 * The policy a folder or skill at or above the node sets itself, or null: tells one an admin set to direct
 * from the default.
 */
export async function explicitWritePolicy(
  tx: Tx,
  nodeId: string,
): Promise<'review' | 'direct' | null> {
  const [row] = await tx.execute<{ policy: string | null }>(
    sql`select explicit_write_policy(${nodeId}::uuid) as policy`,
  );
  return row?.policy === 'direct' || row?.policy === 'review' ? row.policy : null;
}

/**
 * The review policy applies to an agent's writes and to anything through MCP, whoever signed in: a person's
 * token used by Claude.ai or ChatGPT is an AI writing.
 */
export function reviewsWrites(caller: Caller): boolean {
  return caller.kind === 'agent' || caller.via === 'mcp';
}

/**
 * The refusal of a write that once waited for a person's yes. It says what to do instead, and never who the
 * reviewers are or where else the caller could write.
 */
export function peopleOnly(): DomainError {
  return new DomainError(
    'forbidden',
    'This folder takes changes from people only. Save it as a memory instead.',
  );
}

/** One row of reviewers_of (packages/db/sql/104-reviewers.sql): an entry and one of its people. */
export type ReviewerRow = {
  node_id: string;
  folder_id: string;
  folder_path: string;
  entry_id: string;
  principal_id: string | null;
  group_id: string | null;
  group_name: string | null;
  person_id: string | null; // null: a group nobody is in
  person_name: string | null;
  added_at: Date | string;
};

/**
 * The reviewer entries that apply to each node. Postgres decides, outside row-level security, and answers
 * only for nodes the caller can read.
 */
export async function reviewerRows(tx: Tx, nodeIds: string[]): Promise<ReviewerRow[]> {
  const ids = [...new Set(nodeIds)];
  if (ids.length === 0) return [];
  return Array.from(
    await tx.execute<ReviewerRow>(sql`select * from reviewers_of(${`{${ids.join(',')}}`}::uuid[])`),
  );
}
