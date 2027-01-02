import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import type { AnalyticsDays, AnalyticsOverview, Ctx } from '../types.ts';
import { analyticsDays, bounds, CHANNELS, channelSql, everyDay } from './range.ts';

type Totals = AnalyticsOverview['totals'];
type Day = AnalyticsOverview['byDay'][number];
type ChannelRow = { via: string; searches: number; fileReads: number; skillReads: number };

/**
 * GET analytics/overview?days=: what the workspace did over the last `days` UTC days, for any
 * member: totals, one entry a day, the five channels, the loop's proposals and decisions among the
 * improvements the caller may read, and whether the rollup has caught up. Reads activity_daily,
 * never audit_events. Totals are numbers with no file, so every member sees all of them. A key
 * limited to a folder is refused: the totals are of the whole workspace.
 */
export async function getAnalyticsOverview(
  ctx: Ctx,
  caller: Caller,
  input: { days?: AnalyticsDays },
): Promise<AnalyticsOverview> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  const days = analyticsDays(input.days);
  const ws = caller.workspaceId;
  // The rows of the workspace in the window, as `d`. Every query below starts from them.
  const inRange = sql`activity_daily d, bounds b
     where d.workspace_id = ${ws} and d.day between b.first_day and b.last_day`;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const byDay = await tx.execute<Day>(sql`
      with bounds as (${bounds(days)}), days as (${everyDay}), sums as (
        select d.day,
               sum(d.count) filter (where d.kind = 'search') as searches,
               sum(d.count) filter (where d.kind = 'file_read') as file_reads,
               sum(d.count) filter (where d.kind = 'skill_read') as skill_reads,
               sum(d.count) filter (where d.kind = 'memory_saved') as memories_saved
          from ${inRange}
         group by d.day
      )
      select to_char(days.day, 'YYYY-MM-DD') as "day",
             coalesce(s.searches, 0)::int as "searches",
             coalesce(s.file_reads, 0)::int as "fileReads",
             coalesce(s.skill_reads, 0)::int as "skillReads",
             coalesce(s.memories_saved, 0)::int as "memoriesSaved"
        from days left join sums s on s.day = days.day
       order by days.day`);
    const [totals] = await tx.execute<Totals>(sql`
      with bounds as (${bounds(days)}), people as (
        -- A principal the caller's policy does not show (a person who left) counts as a person.
        select count(distinct d.actor_id)::int as n
          from ${inRange}
           and not exists (select 1 from principals p where p.id = d.actor_id and p.kind = 'agent')
      )
      select coalesce(sum(d.count) filter (where d.kind = 'search'), 0)::int as "searches",
             coalesce(sum(d.count) filter (where d.kind = 'search_empty'), 0)::int as "emptySearches",
             coalesce(sum(d.count) filter (where d.kind = 'file_read'), 0)::int as "fileReads",
             coalesce(sum(d.count) filter (where d.kind = 'skill_read'), 0)::int as "skillReads",
             coalesce(sum(d.count) filter (where d.kind = 'memory_saved'), 0)::int as "memoriesSaved",
             coalesce(sum(d.count) filter (where d.kind = 'improvement_accepted'), 0)::int as "accepted",
             coalesce(sum(d.count) filter (where d.kind = 'improvement_dismissed'), 0)::int as "dismissed",
             (select n from people) as "activePeople"
        from ${inRange}`);
    const channels = await tx.execute<ChannelRow>(sql`
      with bounds as (${bounds(days)})
      select ${channelSql} as "via",
             coalesce(sum(d.count) filter (where d.kind = 'search'), 0)::int as "searches",
             coalesce(sum(d.count) filter (where d.kind = 'file_read'), 0)::int as "fileReads",
             coalesce(sum(d.count) filter (where d.kind = 'skill_read'), 0)::int as "skillReads"
        from ${inRange}
       group by 1`);
    // Under row-level security: only the improvements the caller may read. A direct apply may
    // leave decided_at empty; its creation is then when it was applied (as getLoopActivity).
    const [loop] = await tx.execute<AnalyticsOverview['loop']>(sql`
      with bounds as (${bounds(days)}), since as (
        select (first_day::timestamp at time zone 'UTC') as at from bounds
      )
      select count(*) filter (where i.created_at >= s.at)::int as "proposed",
             count(*) filter (where i.status = 'accepted'
                                and coalesce(i.decided_at, i.created_at) >= s.at)::int as "accepted",
             count(*) filter (where i.status = 'dismissed'
                                and coalesce(i.decided_at, i.created_at) >= s.at)::int as "dismissed"
        from improvements i, since s
       where i.workspace_id = ${ws}
         and (i.created_at >= s.at or coalesce(i.decided_at, i.created_at) >= s.at)`);
    const [state] = await tx.execute<{ complete: boolean }>(
      sql`select activity_rollup_complete() as complete`,
    );
    const found = new Map(channels.map((row) => [row.via, row]));
    const reply: AnalyticsOverview = {
      from: String(byDay[0]?.day),
      to: String(byDay.at(-1)?.day),
      totals: { ...(totals as Totals) },
      byDay: byDay.map((row) => ({ ...row })),
      byChannel: CHANNELS.map((via) => ({
        via,
        searches: found.get(via)?.searches ?? 0,
        fileReads: found.get(via)?.fileReads ?? 0,
        skillReads: found.get(via)?.skillReads ?? 0,
      })),
      loop: { ...(loop as AnalyticsOverview['loop']) },
      complete: state?.complete === true,
    };
    await recordAudit(tx, caller, {
      action: 'analytics.overview.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days },
    });
    return reply;
  });
}
