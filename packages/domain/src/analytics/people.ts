import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import type { AnalyticsDays, Ctx, PersonActivity } from '../types.ts';
import { analyticsDays, bounds, iso, seesPeople } from './range.ts';

/** The most rows the people table answers. */
const MAX_PEOPLE = 1_000;

/**
 * GET analytics/people?days=: what each person and agent did over the range. A workspace admin (a
 * person) sees every member, idle ones with zeros, and every principal with activity, someone who
 * left as 'unknown'. Anyone else, an admin's agent included, sees their own row only. A private
 * read counts in its reader's row. Reads activity_daily, never audit_events, and no search text.
 * A key limited to one folder is refused: the counts are of the whole workspace.
 */
export async function listPeopleActivity(
  ctx: Ctx,
  caller: Caller,
  input: { days?: AnalyticsDays },
): Promise<{ data: PersonActivity[] }> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  const days = analyticsDays(input.days);
  const ws = caller.workspaceId;
  const who = seesPeople(caller)
    ? sql`select m.principal_id as id from workspace_members m where m.workspace_id = ${ws}
          union
          select d.actor_id from activity_daily d, bounds b
           where d.workspace_id = ${ws} and d.day between b.first_day and b.last_day`
    : sql`select ${caller.principalId}::uuid as id`;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<{
      id: string;
      name: string | null;
      kind: 'user' | 'agent' | null;
      searches: number;
      file_reads: number;
      skill_reads: number;
      memories_saved: number;
      accepted: number;
      last_at: Date | string | null;
    }>(sql`
      with bounds as (${bounds(days)}), who as (${who}), sums as (
        select d.actor_id as id,
               coalesce(sum(d.count) filter (where d.kind = 'search'), 0)::int as searches,
               coalesce(sum(d.count) filter (where d.kind = 'file_read'), 0)::int as file_reads,
               coalesce(sum(d.count) filter (where d.kind = 'skill_read'), 0)::int as skill_reads,
               coalesce(sum(d.count) filter (where d.kind = 'memory_saved'), 0)::int as memories_saved,
               coalesce(sum(d.count) filter (where d.kind = 'improvement_accepted'), 0)::int as accepted,
               max(d.last_at) as last_at
          from activity_daily d, bounds b
         where d.workspace_id = ${ws} and d.day between b.first_day and b.last_day
           and d.actor_id in (select id from who)
         group by d.actor_id
      )
      -- principals under row-level security: someone who left is not shown, so the name is null.
      select w.id, p.display_name as name, p.kind,
             coalesce(s.searches, 0) as searches, coalesce(s.file_reads, 0) as file_reads,
             coalesce(s.skill_reads, 0) as skill_reads, coalesce(s.memories_saved, 0) as memories_saved,
             coalesce(s.accepted, 0) as accepted, s.last_at
        from who w
        left join sums s on s.id = w.id
        left join principals p on p.id = w.id
       order by coalesce(s.searches + s.file_reads + s.skill_reads + s.memories_saved + s.accepted, 0) desc,
                s.last_at desc nulls last, coalesce(p.display_name, 'unknown'), w.id
       limit ${MAX_PEOPLE}`);
    const data: PersonActivity[] = rows.map((row) => ({
      person: { id: row.id, displayName: row.name ?? 'unknown' },
      kind: row.kind ?? 'user',
      searches: Number(row.searches),
      fileReads: Number(row.file_reads),
      skillReads: Number(row.skill_reads),
      memoriesSaved: Number(row.memories_saved),
      accepted: Number(row.accepted),
      lastActiveAt: row.last_at ? iso(row.last_at) : null,
    }));
    await recordAudit(tx, caller, {
      action: 'analytics.people.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days, count: data.length },
    });
    return { data };
  });
}
