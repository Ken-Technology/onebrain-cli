import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { AnalyticsDays, Ctx, FileActivity, FileActivityRow } from '../types.ts';
import {
  analyticsDays,
  analyticsLimit,
  bounds,
  everyDay,
  folderOf,
  iso,
  seesPeople,
  under,
} from './range.ts';

type Moment = Date | string;

/**
 * GET analytics/files?days=&folder=&limit=: the files read most over the range, among those the
 * caller can read. The join to nodes runs under row-level security, so a file the caller cannot
 * read is in no list; a private file never is (its reads are stored with no node, and the join
 * keeps shared nodes only). With `folder`, only files under it; a folder the caller cannot read
 * answers what a missing folder answers.
 */
export async function listFileActivity(
  ctx: Ctx,
  caller: Caller,
  input: { days?: AnalyticsDays; folder?: string; limit?: number },
): Promise<{ data: FileActivityRow[] }> {
  requireScope(caller, 'read');
  const folder = input.folder === undefined ? '' : normalizePath(input.folder);
  requirePath(caller, folder);
  const days = analyticsDays(input.days);
  const limit = analyticsLimit(input.limit);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const within = await folderOf(tx, caller, folder);
    const rows = await tx.execute<{
      id: string;
      path: string;
      name: string;
      reads: number;
      readers: number;
      last_at: Moment;
    }>(sql`
      with bounds as (${bounds(days)}), agg as (
        select d.resource_id as id, sum(d.count)::int as reads,
               count(distinct d.actor_id)::int as readers, max(d.last_at) as last_at
          from activity_daily d, bounds b
         where d.workspace_id = ${caller.workspaceId} and d.kind = 'file_read'
           and d.resource_id is not null and d.day between b.first_day and b.last_day
         group by d.resource_id
      )
      select n.id, n.path, n.name, agg.reads, agg.readers, agg.last_at
        from agg join nodes n on n.id = agg.id
       where n.kind = 'file' and n.deleted_at is null and n.visibility = 'workspace'
         ${under(within)}
       order by agg.reads desc, agg.last_at desc, n.path
       limit ${limit}`);
    await recordAudit(tx, caller, {
      action: 'analytics.files.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { days, count: rows.length },
    });
    return {
      data: rows.map((row) => ({
        node: { id: row.id, path: row.path, name: row.name },
        reads: row.reads,
        readers: row.readers,
        lastReadAt: iso(row.last_at),
      })),
    };
  });
}

/**
 * GET analytics/file?path=&days=: the reads of one file over the range, one entry a day, and who
 * read it for a workspace admin (null for anyone else). 404, as GET files answers, when the caller
 * cannot read the file or it is not a file. A private file answers no reads: they are stored with
 * no node and are never tied to it.
 */
export async function getFileActivity(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; days?: AnalyticsDays },
): Promise<FileActivity> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  const days = analyticsDays(input.days);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    if (node?.kind !== 'file' || !node.currentVersion) {
      throw await pathNotFound(tx, caller, path, 'No such file');
    }
    // The file's reads in the window, as `d`. For a private file a constant false: its reads are
    // never tied to it, and the planner reads no row of activity_daily for it.
    const reads = sql`activity_daily d, bounds b
       where ${node.visibility === 'workspace' ? sql`d.resource_id = ${node.id}` : sql`false`}
         and d.workspace_id = ${caller.workspaceId} and d.kind = 'file_read'
         and d.day between b.first_day and b.last_day`;
    const byDay = await tx.execute<{ day: string; reads: number }>(sql`
      with bounds as (${bounds(days)}), days as (${everyDay}), sums as (
        select d.day, sum(d.count)::int as reads from ${reads} group by d.day
      )
      select to_char(days.day, 'YYYY-MM-DD') as "day", coalesce(s.reads, 0)::int as "reads"
        from days left join sums s on s.day = days.day
       order by days.day`);
    const [totals] = await tx.execute<{ reads: number; readers: number; last_at: Moment | null }>(
      sql`
      with bounds as (${bounds(days)})
      select coalesce(sum(d.count), 0)::int as reads, count(distinct d.actor_id)::int as readers,
             max(d.last_at) as last_at
        from ${reads}`,
    );
    let people: FileActivity['people'] = null;
    if (seesPeople(caller)) {
      // A reader the caller's policy does not show (a person who left) is named 'unknown'.
      const rows = await tx.execute<{
        id: string;
        name: string | null;
        reads: number;
        last_at: Moment;
      }>(
        sql`
        with bounds as (${bounds(days)}), per as (
          select d.actor_id as id, sum(d.count)::int as reads, max(d.last_at) as last_at
            from ${reads}
           group by d.actor_id
        )
        select per.id, p.display_name as name, per.reads, per.last_at
          from per left join principals p on p.id = per.id
         order by per.reads desc, per.last_at desc, per.id
         limit 100`,
      );
      people = rows.map((row) => ({
        person: { id: row.id, displayName: row.name ?? 'unknown' },
        reads: row.reads,
        lastReadAt: iso(row.last_at),
      }));
    }
    await recordAudit(tx, caller, {
      action: 'analytics.file.read',
      resourceKind: 'file',
      resourceId: node.id,
      detail: { days },
    });
    return {
      reads: totals?.reads ?? 0,
      readers: totals?.readers ?? 0,
      lastReadAt: totals?.last_at ? iso(totals.last_at) : null,
      byDay: byDay.map((row) => ({ day: row.day, reads: row.reads })),
      people,
    };
  });
}
