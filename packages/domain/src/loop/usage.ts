import { type Caller, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { centsOf } from '../models/usage.ts';
import type { Ctx, LoopUsageDay } from '../types.ts';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 90;
/** The page of getLoopStatus (loop/status.ts:16); keep the two equal. */
const CHARS_PER_PAGE = 3_000;

type Row = {
  date: string;
  job_kind: string;
  chars: string | number;
  cost: string | number;
};

/**
 * The statement GET loop/usage runs: the workspace's rows of model_usage_days, the sums of
 * model_usage by UTC day and job kind that its triggers keep exact (sql/301-model-usage-days.sql),
 * from the first of the last `days` UTC days on. One row per day and job kind, read by the table's
 * key, however many calls the days had.
 */
export function loopUsageQuery(workspaceId: string, days: number): SQL {
  return sql`
    select to_char(day, 'YYYY-MM-DD') as date, job_kind, chars_read as chars, cost_microusd as cost
      from model_usage_days
     where workspace_id = ${workspaceId}
       and day >= (now() at time zone 'UTC')::date - ${days - 1}::int
     order by day, job_kind`;
}

/**
 * GET loop/usage?days=: what the loop's model calls read and cost, by UTC day and job kind, the
 * last `days` days (today included), oldest first. Only days and jobs with a call have an entry.
 * UTC, like the monthly cap (models/usage.ts monthStart). Each day's pages and cents are rounded
 * on their own, by the rules of getLoopStatus, so a month's days can add up to a few cents more or
 * less than its total there. Admins who are people only. The schema lets any number through as days:
 * refuse here what is not a whole number from 1 to 90. Reads the day sums (loopUsageQuery).
 */
export async function getLoopUsage(
  ctx: Ctx,
  caller: Caller,
  input: { days?: number },
): Promise<{ data: LoopUsageDay[] }> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  const days = input.days ?? DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new DomainError('invalid_request', `days is a whole number from 1 to ${MAX_DAYS}`);
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<Row>(loopUsageQuery(caller.workspaceId, days));
    const data = rows.map((row) => ({
      date: row.date,
      jobKind: row.job_kind,
      pagesRead: Math.ceil(Number(row.chars) / CHARS_PER_PAGE),
      costCents: centsOf(Number(row.cost)),
    }));
    await recordAudit(tx, caller, {
      action: 'loop.usage.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days },
    });
    return { data };
  });
}
