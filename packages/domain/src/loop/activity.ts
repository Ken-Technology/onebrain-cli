import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { withoutJit } from '../no-jit.ts';
import type { Ctx, LoopDay } from '../types.ts';

const MAX_DAYS = 90;
// A zone name, never an offset: Postgres reads '+05:00' with the POSIX sign, five hours west.
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;
const notAZone = () => new DomainError('invalid_request', 'tz is not a time zone');

/**
 * The IANA name Intl gives `tz`, or null when it is not one. Intl matches names in any case and
 * knows a few old ones Postgres no longer does (US/Pacific-New); its canonical name is one both
 * know, so Postgres gets that.
 */
function zoneName(tz: string): string | null {
  if (!ZONE_NAME.test(tz)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

type Row = Record<keyof LoopDay, string | number>;

/**
 * GET loop/activity?days=&tz=: what the loop and the people around it did, one entry a calendar
 * day in `tz`, the last `days` days ending today, oldest first. Any member; each count is of what
 * the caller may read: improvements and memories under row-level security, the sources the loop
 * finished through loop_sources_read() (101-loop-overview.sql). Every read starts at the first
 * day. It does not check the workspace key. A key limited to one folder is refused: row-level
 * security does not apply its path prefix, so its counts would be of the whole workspace.
 */
export async function getLoopActivity(
  ctx: Ctx,
  caller: Caller,
  input: { days?: number; tz?: string },
): Promise<{ data: LoopDay[] }> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  // The schema lets any number through.
  const days = input.days ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new DomainError('invalid_request', 'days is a whole number from 1 to 90');
  }
  const tz = zoneName(input.tz ?? 'UTC');
  if (tz === null) throw notAZone();
  const ws = caller.workspaceId;
  // When the first day starts in tz. Written into each read, not read from a CTE: the planner then
  // knows the bound, and counts the memories of the days asked through memories_created_idx
  // (303-memories-created.sql) instead of reading every memory of the workspace.
  const since = sql`(((now() at time zone ${tz})::date - ${days - 1}::int)::timestamp at time zone ${tz})`;
  try {
    return await withPrincipal(ctx.db, caller, async (tx) => {
      await withoutJit(tx);
      // Days are counted as dates, not as 24 hours, so a change of clocks moves nothing.
      const rows = await tx.execute<Row>(sql`
        with bounds as (
          select (now() at time zone ${tz})::date - ${days - 1}::int as first_day,
                 (now() at time zone ${tz})::date as last_day
        ), days as (
          select g::date as day
            from bounds, generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') g
        ), mem as (
          select (m.created_at at time zone ${tz})::date as day, count(*)::int as n
            from memories m
           where m.workspace_id = ${ws} and m.created_at >= ${since}
           group by 1
        ), made as (
          select (i.created_at at time zone ${tz})::date as day, count(*)::int as n
            from improvements i
           where i.workspace_id = ${ws} and i.created_at >= ${since}
           group by 1
        ), decided as (
          -- A direct apply may leave decided_at empty; its creation is then when it was applied.
          select (coalesce(i.decided_at, i.created_at) at time zone ${tz})::date as day,
                 count(*) filter (where i.status = 'accepted')::int as accepted,
                 count(*) filter (where i.status = 'dismissed')::int as dismissed
            from improvements i
           where i.workspace_id = ${ws} and i.status in ('accepted', 'dismissed')
             and coalesce(i.decided_at, i.created_at) >= ${since}
           group by 1
        ), src as (
          select r.day, r.sources as n from loop_sources_read(${since}, ${tz}) r
        )
        select to_char(days.day, 'YYYY-MM-DD') as "date",
               coalesce(src.n, 0) as "sourcesRead",
               coalesce(mem.n, 0) as "memories",
               coalesce(made.n, 0) as "proposed",
               coalesce(decided.accepted, 0) as "accepted",
               coalesce(decided.dismissed, 0) as "dismissed"
          from days
          left join src on src.day = days.day
          left join mem on mem.day = days.day
          left join made on made.day = days.day
          left join decided on decided.day = days.day
         order by days.day`);
      const data: LoopDay[] = rows.map((row) => ({
        date: String(row.date),
        sourcesRead: Number(row.sourcesRead),
        memories: Number(row.memories),
        proposed: Number(row.proposed),
        accepted: Number(row.accepted),
        dismissed: Number(row.dismissed),
      }));
      await recordAudit(tx, caller, {
        action: 'loop.activity.read',
        resourceKind: 'workspace',
        resourceId: caller.workspaceId,
        detail: { days },
      });
      return { data };
    });
  } catch (error) {
    // 22023: a zone Intl knows and this server's time zone data does not (one newer than it).
    if (pgErrorCode(error) === '22023') throw notAZone();
    throw error;
  }
}
