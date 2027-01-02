import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../../errors.ts';

/**
 * The cited memories of a loop proposal that may not feed its node any more; empty when all may,
 * and for an improvement that is not the loop's. Postgres decides (restricted_evidence in
 * packages/db/sql/77-settle-improvement.sql), the same for the tick and for a reviewer. The ids
 * are for the loop's own checks, like feeds.ts: never return them to a caller of the API.
 */
export async function restrictedEvidence(tx: Tx, improvementId: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(
    sql`select r as id from unnest(restricted_evidence(${improvementId}::uuid)) as r order by r`,
  );
  return Array.from(rows, (row) => row.id);
}

/**
 * The cited memories of a loop proposal that may no longer stand in a file: corrected, forgotten,
 * rejected, expired or gone, or at tier 6 (D7). Empty when none are, and for an improvement that
 * is not the loop's. Postgres decides (outdated_evidence in packages/db/sql/94-loop-outdated.sql),
 * with search's meaning of live, the same for the tick and for a reviewer. Ids for the loop's own
 * checks only.
 */
export async function outdatedEvidence(tx: Tx, improvementId: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(
    sql`select r as id from unnest(outdated_evidence(${improvementId}::uuid)) as r order by r`,
  );
  return Array.from(rows, (row) => row.id);
}

/**
 * Core's accept calls this before it writes the version. 409 instead of publishing: outdated when
 * a cited memory is no longer live (checked first, in the tick's order), evidence_restricted when
 * one may no longer feed the file.
 */
export async function assertEvidenceAllowed(
  tx: Tx,
  improvement: { id: string; nodeId: string; proposedBy: string },
): Promise<void> {
  if ((await outdatedEvidence(tx, improvement.id)).length > 0) {
    throw new DomainError('outdated', 'A memory this proposal rests on was corrected or forgotten');
  }
  if ((await restrictedEvidence(tx, improvement.id)).length > 0) {
    throw new DomainError(
      'evidence_restricted',
      'A source of this proposal is no longer visible to everyone who can read the file',
    );
  }
}
