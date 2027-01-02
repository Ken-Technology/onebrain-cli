import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import {
  effectiveWritePolicy,
  explicitWritePolicy,
  peopleOnly,
  reviewsWrites,
} from '../access/write-policy.ts';
import { DomainError } from '../errors.ts';

/** Paths here are already normalized (normalizePath in tree/nodes.ts): no leading or trailing slash. */
export function parentPath(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? '' : path.slice(0, cut);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function isWithin(path: string, folder: string): boolean {
  return folder === '' || path === folder || path.startsWith(`${folder}/`);
}

export function assertNotRoot(path: string): void {
  if (path === '') {
    throw new DomainError('invalid_request', 'The workspace root cannot be changed this way');
  }
}

/**
 * An agent, or anything through MCP, may not restore or delete in a review folder, nor, with no policy set, a
 * shared skill or anything under it, which would cut an unchecked release. A folder set to direct allows
 * both.
 */
export async function refuseAgentInReview(tx: Tx, caller: Caller, nodeId: string): Promise<void> {
  if (!reviewsWrites(caller)) return;
  if ((await effectiveWritePolicy(tx, nodeId)) === 'review') {
    throw peopleOnly();
  }
  if ((await explicitWritePolicy(tx, nodeId)) === null && (await partOfSkill(tx, nodeId))) {
    throw new DomainError(
      'forbidden',
      'An agent cannot restore or delete a skill or its files. Save what should change as a memory instead.',
    );
  }
}

/** A shared skill folder, a SKILL.md, or a file or folder under a live skill. */
async function partOfSkill(tx: Tx, nodeId: string): Promise<boolean> {
  const [row] = await tx.execute<{ skill: boolean }>(sql`
    select n.visibility::text <> 'private' and (
             n.kind::text = 'skill' or n.name = 'SKILL.md' or exists (
               select 1 from nodes s
               where s.workspace_id = n.workspace_id and s.id = any (n.ancestors)
                 and s.kind::text = 'skill' and s.deleted_at is null)) as skill
    from nodes n where n.id = ${nodeId}`);
  return row?.skill === true;
}
