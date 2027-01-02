import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { findSkill } from '../skills/load.ts';
import type { AnalyticsDays, Ctx, SkillActivity, SkillActivityRow } from '../types.ts';
import { analyticsDays, analyticsLimit, bounds, iso, seesPeople } from './range.ts';

/**
 * GET analytics/skills?days=&limit=: the skills read most over the range, among those the caller
 * can read. The join to nodes runs under row-level security, so a skill the caller cannot read is
 * in no list; a deleted or purged skill is in none either. A key limited to one folder is refused:
 * the list is of the whole workspace.
 */
export async function listSkillActivity(
  ctx: Ctx,
  caller: Caller,
  input: { days?: AnalyticsDays; limit?: number },
): Promise<{ data: SkillActivityRow[] }> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  const days = analyticsDays(input.days);
  const limit = analyticsLimit(input.limit);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<{
      name: string;
      path: string;
      reads: number;
      readers: number;
      last_at: Date | string;
    }>(sql`
      with bounds as (${bounds(days)}), agg as (
        select d.resource_id as id, sum(d.count)::int as reads,
               count(distinct d.actor_id)::int as readers, max(d.last_at) as last_at
          from activity_daily d, bounds b
         where d.workspace_id = ${caller.workspaceId} and d.kind = 'skill_read'
           and d.resource_id is not null and d.day between b.first_day and b.last_day
         group by d.resource_id
      )
      select n.name, n.path, agg.reads, agg.readers, agg.last_at
        from agg join nodes n on n.id = agg.id
       where n.kind = 'skill' and n.deleted_at is null and n.visibility = 'workspace'
       order by agg.reads desc, agg.last_at desc, n.path
       limit ${limit}`);
    const data: SkillActivityRow[] = rows.map((row) => ({
      name: row.name,
      path: row.path,
      reads: Number(row.reads),
      readers: Number(row.readers),
      lastReadAt: iso(row.last_at),
    }));
    await recordAudit(tx, caller, {
      action: 'analytics.skills.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days, count: data.length },
    });
    return { data };
  });
}

/**
 * GET analytics/skills/{name}?days=: the pulls of one skill over the range, one entry a day split
 * by channel (the loop's reads under 'unknown'), and who pulled it for a workspace admin (null for
 * anyone else). findSkill answers a hidden skill, a missing one and one outside a key's prefix
 * with the same 404, before any count is read.
 */
export async function getSkillActivity(
  ctx: Ctx,
  caller: Caller,
  input: { name: string; days?: AnalyticsDays },
): Promise<SkillActivity> {
  requireScope(caller, 'read');
  const days = analyticsDays(input.days);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const skill = await findSkill(tx, caller, input.name);
    const where = sql`d.workspace_id = ${caller.workspaceId} and d.kind = 'skill_read'
      and d.resource_id = ${skill.id} and d.day between b.first_day and b.last_day`;
    const byDay = await tx.execute<{
      day: string;
      rest: number;
      mcp: number;
      cli: number;
      desktop: number;
      unknown: number;
    }>(sql`
      with bounds as (${bounds(days)}), days as (
        select g::date as day
          from bounds, generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') g
      ), sums as (
        select d.day,
               sum(d.count) filter (where d.via = 'rest') as rest,
               sum(d.count) filter (where d.via = 'mcp') as mcp,
               sum(d.count) filter (where d.via = 'cli') as cli,
               sum(d.count) filter (where d.via = 'desktop') as desktop,
               sum(d.count) filter (where d.via not in ('rest', 'mcp', 'cli', 'desktop')) as unknown
          from activity_daily d, bounds b
         where ${where}
         group by d.day
      )
      select to_char(days.day, 'YYYY-MM-DD') as "day",
             coalesce(s.rest, 0)::int as "rest", coalesce(s.mcp, 0)::int as "mcp",
             coalesce(s.cli, 0)::int as "cli", coalesce(s.desktop, 0)::int as "desktop",
             coalesce(s.unknown, 0)::int as "unknown"
        from days left join sums s on s.day = days.day
       order by days.day`);
    const [totals] = await tx.execute<{ reads: number; readers: number }>(sql`
      with bounds as (${bounds(days)})
      select coalesce(sum(d.count), 0)::int as reads, count(distinct d.actor_id)::int as readers
        from activity_daily d, bounds b
       where ${where}`);
    let people: SkillActivity['people'] = null;
    if (seesPeople(caller)) {
      // principals under row-level security: someone who left is not shown, so the name is null.
      const rows = await tx.execute<{
        id: string;
        name: string | null;
        reads: number;
        last_at: Date | string;
      }>(sql`
        with bounds as (${bounds(days)})
        select d.actor_id as id, p.display_name as name, sum(d.count)::int as reads,
               max(d.last_at) as last_at
          from activity_daily d cross join bounds b
          left join principals p on p.id = d.actor_id
         where ${where}
         group by d.actor_id, p.display_name
         order by reads desc, last_at desc, d.actor_id
         limit 100`);
      people = rows.map((row) => ({
        person: { id: row.id, displayName: row.name ?? 'unknown' },
        reads: Number(row.reads),
        lastReadAt: iso(row.last_at),
      }));
    }
    await recordAudit(tx, caller, {
      action: 'analytics.skill.read',
      resourceKind: 'skill',
      resourceId: skill.id,
      detail: { days },
    });
    return {
      reads: Number(totals?.reads ?? 0),
      readers: Number(totals?.readers ?? 0),
      byDay: byDay.map((row) => ({
        day: String(row.day),
        rest: Number(row.rest),
        mcp: Number(row.mcp),
        cli: Number(row.cli),
        desktop: Number(row.desktop),
        unknown: Number(row.unknown),
      })),
      people,
    };
  });
}
