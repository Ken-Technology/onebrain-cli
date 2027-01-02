import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/**
 * After an improvement is accepted or dismissed: settles its cited memories when it is a loop
 * proposal, and does nothing for any other. Postgres decides and checks who decided it
 * (settle_improvement in packages/db/sql/77-settle-improvement.sql). Core's accept and dismiss
 * record the audit event; the loop's direct apply records its own.
 */
export async function settleImprovement(
  tx: Tx,
  improvementId: string,
  outcome: 'accepted' | 'dismissed',
): Promise<void> {
  await tx.execute(sql`select settle_improvement(${improvementId}::uuid, ${outcome})`);
}
