import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { thresholds } from '../loop/thresholds.ts';
import type { ConfidenceFactors, Ctx } from '../types.ts';

const DAY_MS = 86_400_000;

const listOf = (values: string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/**
 * The memories among `items` that carry `verify: true` (S-tier D40): tier 4 or higher, one source,
 * older than verifyUseDays, and not checked by the verifier in the last verifyUseDays days (the
 * check's cache, memories.verified_at). Not one with no tier yet, which the factors read as 4: the
 * verifier leaves it until 223-stier-trust-tiers.sql gives it one. The caller queues queueVerify
 * for each after its commit.
 * Runs in the caller's transaction and names the workspace itself, so it holds without row-level
 * security too; writes nothing.
 */
export async function markVerifyOnUse(
  ctx: Ctx,
  tx: Tx,
  workspaceId: string,
  items: { id: string; factors: ConfidenceFactors }[],
  now: Date,
): Promise<Set<string>> {
  const before = new Date(now.getTime() - thresholds(ctx.env).verifyUseDays * DAY_MS);
  const old = items
    .filter(
      ({ factors }) =>
        factors.kind === 'memory' &&
        factors.tier >= 4 &&
        factors.corroboration <= 1 &&
        factors.createdAt < before,
    )
    .map((item) => item.id);
  if (old.length === 0) return new Set();
  const rows = await tx.execute<{ id: string }>(sql`
    select id from memories
    where workspace_id = ${workspaceId} and id in (${listOf([...new Set(old)])})
      and source_tier is not null
      and (verified_at is null or verified_at < ${before.toISOString()}::timestamptz)`);
  return new Set(rows.map((row) => row.id));
}
