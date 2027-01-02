import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { Ctx, ReviewStats } from '../types.ts';
import { folderOf, under } from './range.ts';

/** How far ahead "due soon" looks, today included: the window of the tree's review=soon filter. */
const SOON_DAYS = 14;

/**
 * GET analytics/review?folder=: the live shared files the caller can read (under `folder` when
 * given), by review state from node_meta: past their review date, due from today through
 * SOON_DAYS days ahead (so the two never overlap), with no date, and marked reviewed in the last
 * 30 days. Days are UTC.
 */
export async function getReviewStats(
  ctx: Ctx,
  caller: Caller,
  input: { folder?: string },
): Promise<ReviewStats> {
  requireScope(caller, 'read');
  const folder = input.folder === undefined ? '' : normalizePath(input.folder);
  requirePath(caller, folder);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const within = await folderOf(tx, caller, folder);
    const [row] = await tx.execute<ReviewStats>(sql`
      with today as (select (now() at time zone 'UTC')::date as d)
      select count(*)::int as "files",
             count(*) filter (where m.review_by < t.d)::int as "pastDue",
             count(*) filter (where m.review_by between t.d and t.d + ${SOON_DAYS}::int)::int as "dueSoon",
             count(*) filter (where m.review_by is null)::int as "noDate",
             count(*) filter (where m.reviewed_at >= now() - interval '30 days')::int as "reviewed30"
        from nodes n cross join today t
        left join node_meta m on m.node_id = n.id
       where n.workspace_id = ${caller.workspaceId} and n.kind = 'file' and n.deleted_at is null
         and n.visibility = 'workspace' and coalesce(n.current_version, 0) > 0
         ${under(within)}`);
    const stats: ReviewStats = { ...(row as ReviewStats) };
    await recordAudit(tx, caller, {
      action: 'analytics.review.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { files: stats.files },
    });
    return stats;
  });
}
