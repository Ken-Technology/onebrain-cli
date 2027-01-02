import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';
import { insidePrefix } from './route.ts';
import type { FolderMapStats, StayReason } from './types.ts';

/** GET folder-map/stats with no `since`: the last 30 days. */
export const STATS_DAYS = 30;

/**
 * GET folder-map/stats: how the folder map's router took the workspace's new memories since
 * `since` (an ISO time; the last STATS_DAYS days when left out), one line per how, why and folder:
 * by repository, by similarity, to the landing folder, or left in the capture folder and why. One
 * grouped count over memory_routes (folder_map_stats, sql/361-folder-map.sql). A workspace admin
 * who is a person only: the numbers say how much is filed where. A key limited to a path prefix
 * reads the lines of the folders inside it only, as every other read of that key (a deleted
 * folder's, whose path is gone, not at all). Counts and paths, no content; the audit event
 * `folder_map.stats` holds counts only.
 */
export async function folderMapStats(
  ctx: Ctx,
  caller: Caller,
  input: { since?: string | undefined } = {},
): Promise<FolderMapStats> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  const since =
    input.since === undefined
      ? new Date(Date.now() - STATS_DAYS * 24 * 60 * 60 * 1000)
      : new Date(input.since);
  if (Number.isNaN(since.getTime())) {
    throw new DomainError('invalid_request', 'since is a date and time (ISO 8601)');
  }
  const scoped = caller.pathPrefix !== null && caller.pathPrefix !== '';
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<{
      route_kind: string;
      stay_why: StayReason | null;
      folder_path: string | null;
      memories: string | number;
    }>(sql`select * from folder_map_stats(${since.toISOString()}::timestamptz)`);
    const routes = rows
      .filter(
        (row) =>
          !scoped || (row.folder_path !== null && insidePrefix(caller.pathPrefix, row.folder_path)),
      )
      .map((row) => ({
        route: row.route_kind,
        why: row.stay_why,
        folder: row.folder_path,
        memories: Number(row.memories),
      }));
    await recordAudit(tx, caller, {
      action: 'folder_map.stats',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: {
        lines: routes.length,
        memories: routes.reduce((sum, line) => sum + line.memories, 0),
      },
    });
    return { since: since.toISOString(), routes };
  });
}
