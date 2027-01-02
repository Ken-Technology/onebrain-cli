import type { Caller, Tx } from '@onebrain/db';
import { reviewerRows, reviewsWrites } from '../access/write-policy.ts';
import { DomainError } from '../errors.ts';
import type { Improvement, Ref } from '../types.ts';
import type { BareImprovement } from './shape.ts';

export {
  effectiveWritePolicy,
  explicitWritePolicy,
  type ReviewerRow,
  reviewerRows,
  reviewsWrites,
} from '../access/write-policy.ts';

/** Throws forbidden unless the caller may decide a review: a person, not through MCP. */
export function requireReviewer(caller: Caller): void {
  if (reviewsWrites(caller)) {
    throw new DomainError(
      'forbidden',
      'Only a person can accept an improvement, in the app or the CLI, not an AI client',
    );
  }
}

/** The folder whose reviewers apply to a node, and the people they come to, groups opened up. */
export type FolderReviewers = { folderId: string; folderPath: string; people: Ref[] };

/**
 * Per node, who reviews it. No entry in the map: nothing at or above the node has reviewers, and
 * any writer decides. `people` may be empty while the folder has entries (a group nobody is in):
 * then only an admin decides. Call it inside withPrincipal, before recordAudit.
 */
export async function reviewersOf(
  tx: Tx,
  nodeIds: string[],
): Promise<Map<string, FolderReviewers>> {
  const out = new Map<string, FolderReviewers>();
  for (const row of await reviewerRows(tx, nodeIds)) {
    let found = out.get(row.node_id);
    if (!found) {
      found = { folderId: row.folder_id, folderPath: row.folder_path, people: [] };
      out.set(row.node_id, found);
    }
    if (row.person_id && !found.people.some((one) => one.id === row.person_id)) {
      found.people.push({ id: row.person_id, displayName: row.person_name ?? 'unknown' });
    }
  }
  for (const found of out.values()) {
    found.people.sort(
      (x, y) => x.displayName.localeCompare(y.displayName) || x.id.localeCompare(y.id),
    );
  }
  return out;
}

/** The improvements with who decides them, in the order given. Inside withPrincipal, before recordAudit. */
export async function withReviewers(
  tx: Tx,
  rows: { improvement: BareImprovement; nodeId: string }[],
): Promise<Improvement[]> {
  const found = await reviewersOf(
    tx,
    rows.map((row) => row.nodeId),
  );
  return rows.map((row) => {
    const reviewers = found.get(row.nodeId);
    return {
      ...row.improvement,
      reviewers: reviewers?.people ?? [],
      reviewersFrom: reviewers?.folderPath ?? null,
    };
  });
}

/**
 * Whether the caller may decide an improvement on a file with these reviewers, the write check
 * aside: anyone when the file has none; else one of them, or a workspace admin, so that a folder
 * whose reviewers all left is not stuck. `askerId` is given by dismiss alone: the person who asked
 * for a review may withdraw it.
 */
export function mayDecide(
  caller: Caller,
  reviewers: FolderReviewers | undefined,
  askerId?: string | null,
): boolean {
  if (!reviewers) return true;
  if (caller.role === 'admin') return true;
  if (askerId && askerId === caller.principalId) return true;
  return reviewers.people.some((one) => one.id === caller.principalId);
}

/** 403 for a writer who is not one of the folder's reviewers. */
export function notReviewer(doing: 'accept' | 'dismiss'): DomainError {
  return new DomainError('forbidden', `Only this folder's reviewers can ${doing} this`, {
    reason: 'not_reviewer',
  });
}
