import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, Quality } from '../types.ts';
import { accuracyByConfidence } from './bands.ts';

/** The window GET analytics/quality reads when none is given. */
export const QUALITY_DEFAULT_DAYS = 30;

type Ratio = { numerator: number; denominator: number };
const ratio = (row: { numerator: unknown; denominator: unknown }): Ratio => ({
  numerator: Number(row.numerator),
  denominator: Number(row.denominator),
});

/**
 * GET analytics/quality?days=: the quality-rollup's numbers over the `days` complete UTC days
 * before today (default 30, 1 to 90), added up. Row-level security decides which rows count: every
 * member sees the rows with no folder, a folder's accuracy only with the folder, an admin every
 * row. A metric with no row is 0 of 0. A key limited to a folder is refused: the rates are of the
 * whole workspace (as GET analytics/overview). byConfidence is the judge's labels on memories in
 * the same days by confidence band (accuracyByConfidence), read from the labels themselves: a
 * sample stores no confidence for the rollup to count.
 */
export async function getQuality(
  ctx: Ctx,
  caller: Caller,
  input: { days?: number },
): Promise<Quality> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  const days = input.days ?? QUALITY_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new DomainError('invalid_request', 'days is a whole number from 1 to 90');
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    const window = sql`q.workspace_id = ${caller.workspaceId}
      and q.day >= (now() at time zone 'UTC')::date - ${days}::int
      and q.day < (now() at time zone 'UTC')::date`;
    const sums = await tx.execute<{ metric: string; numerator: number; denominator: number }>(sql`
      select q.metric, sum(q.numerator)::int as numerator, sum(q.denominator)::int as denominator
        from quality_daily q
       where ${window} and q.metric <> 'junk'
       group by q.metric`);
    const junk = await tx.execute<{
      writer_kind: string | null;
      source_kind: string | null;
      numerator: number;
      denominator: number;
    }>(sql`
      select q.writer_kind, q.source_kind,
             sum(q.numerator)::int as numerator, sum(q.denominator)::int as denominator
        from quality_daily q
       where ${window} and q.metric = 'junk'
       group by q.writer_kind, q.source_kind
       order by q.writer_kind, q.source_kind nulls first`);
    const folders = await tx.execute<{ path: string; numerator: number; denominator: number }>(sql`
      select n.path, sum(q.numerator)::int as numerator, sum(q.denominator)::int as denominator
        from quality_daily q
        join nodes n on n.workspace_id = q.workspace_id and n.id = q.folder_node_id
                    and n.deleted_at is null
       where ${window} and q.metric = 'accuracy'
       group by n.path
       order by n.path`);
    // The judge's labels on memories over the same days, by confidence when judged (checklist 12).
    const bands = await accuracyByConfidence(
      tx,
      sql`q.workspace_id = ${caller.workspaceId}
        and q.sampled_at >= (((now() at time zone 'UTC')::date - ${days}::int)::timestamp at time zone 'UTC')
        and q.sampled_at < (((now() at time zone 'UTC')::date)::timestamp at time zone 'UTC')`,
    );
    const found = new Map(sums.map((row) => [row.metric, ratio(row)]));
    const rate = (metric: string): Ratio => found.get(metric) ?? { numerator: 0, denominator: 0 };
    await recordAudit(tx, caller, {
      action: 'analytics.quality.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days },
    });
    return {
      days,
      rates: {
        hit: rate('hit'),
        usedAfterRecall: rate('used_after_recall'),
        correction: rate('correction'),
        staleUse: rate('stale_use'),
        revert: rate('revert'),
        accuracy: rate('accuracy'),
      },
      junk: junk.map((row) => ({
        writerKind: row.writer_kind ?? 'unknown', // the rollup always sets it on a junk row
        sourceKind: row.source_kind,
        ...ratio(row),
      })),
      byFolder: folders.map((row) => ({ path: row.path, accuracy: ratio(row) })),
      byConfidence: bands.map((band) => ({
        from: band.from,
        to: band.to,
        accuracy: { numerator: band.right, denominator: band.sampled },
      })),
    };
  });
}
