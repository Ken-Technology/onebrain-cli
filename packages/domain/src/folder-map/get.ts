import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';
import { insidePrefix } from './route.ts';
import type { FolderTuning } from './tune.ts';
import type { FolderMap, FolderMapEntry, FolderMapTuning } from './types.ts';

export const DESCRIPTION_COLUMN = 'folder_map_entries.description_enc';

const NO_TUNING: FolderMapTuning = {
  on: false,
  passed: false,
  floor: null,
  margin: null,
  precision: null,
  coverage: null,
  sample: 0,
  routed: 0,
  reason: null,
  tunedAt: null,
  folders: [],
};

const iso = (value: string | Date | null) =>
  value === null ? null : new Date(value).toISOString();

/**
 * The workspace's folder map as this caller may see it, inside the caller's transaction: the
 * landing folder and the entries whose folder the caller may read (the join to nodes goes through
 * the caller's own policy, so a restricted folder they cannot see is not named), by path. A key
 * limited to a path prefix is shown only what is inside it: the entries there, and the landing
 * folder only when it is there too (null otherwise), as every other read of that key. A workspace
 * with no map answers one with no landing folder and no entries.
 */
export async function readFolderMap(tx: Tx, ctx: Ctx, caller: Caller): Promise<FolderMap> {
  const [map] = await tx.execute<{
    landing: string | null;
    similarity: boolean;
    floor: number | null;
    margin: number | null;
    tuned_at: string | Date | null;
    tune_precision: number | null;
    tune_coverage: number | null;
    tune_sample: number;
    tune_routed: number;
    tune_reason: string | null;
    tune_folders: FolderTuning[] | null;
    profiles_at: string | Date | null;
    updated_at: string | Date;
  }>(sql`
    select (select n.path from nodes n
             where n.workspace_id = m.workspace_id and n.id = m.landing_node_id
               and n.kind = 'folder' and n.deleted_at is null) as landing,
           m.similarity, m.floor, m.margin, m.tuned_at, m.tune_precision, m.tune_coverage,
           m.tune_sample, m.tune_routed, m.tune_reason, m.tune_folders, m.profiles_at,
           m.updated_at
      from folder_maps m where m.workspace_id = ${caller.workspaceId}`);
  if (!map) {
    return {
      mapped: false,
      landing: null,
      similarity: false,
      entries: [],
      tuning: NO_TUNING,
      profilesAt: null,
      updatedAt: null,
    };
  }
  const rows = await tx.execute<{
    id: string;
    folder_node_id: string;
    path: string;
    description_enc: Buffer;
    repos: string[];
    similarity: boolean;
  }>(sql`
    select e.id, e.folder_node_id, n.path, e.description_enc, e.repos, e.similarity
      from folder_map_entries e
      join nodes n on n.workspace_id = e.workspace_id and n.id = e.folder_node_id
                  and n.kind = 'folder' and n.deleted_at is null
     where e.workspace_id = ${caller.workspaceId}
     order by n.path`);
  const entries: FolderMapEntry[] = [];
  for (const row of rows) {
    if (!insidePrefix(caller.pathPrefix, row.path)) continue;
    entries.push({
      folder: row.path,
      description: await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        DESCRIPTION_COLUMN,
        row.id,
        row.description_enc,
      ),
      repos: [...row.repos].sort(),
      similarity: row.similarity,
    });
  }
  const passed = map.floor !== null && map.margin !== null;
  const brief = { ...NO_TUNING, on: map.similarity && passed, passed, tunedAt: iso(map.tuned_at) };
  // The numbers, the reason and each folder's line of the tuning: a workspace admin's only. They
  // say how much is filed where, and that folders with similarity off exist.
  const admin = caller.kind === 'user' && caller.role === 'admin';
  // Each folder's line names only a folder the caller is shown: inside a key's prefix.
  const pathOf = new Map(
    rows
      .filter((row) => insidePrefix(caller.pathPrefix, row.path))
      .map((row) => [row.folder_node_id, row.path]),
  );
  return {
    mapped: true,
    landing:
      map.landing !== null && insidePrefix(caller.pathPrefix, map.landing) ? map.landing : null,
    similarity: map.similarity,
    entries,
    tuning: admin
      ? {
          ...brief,
          floor: map.floor,
          margin: map.margin,
          precision: map.tune_precision,
          coverage: map.tune_coverage,
          sample: map.tune_sample,
          routed: map.tune_routed,
          reason: passed ? null : map.tune_reason,
          folders: (map.tune_folders ?? [])
            .flatMap(({ folderId, ...numbers }) => {
              const folder = pathOf.get(folderId);
              return folder === undefined ? [] : [{ folder, ...numbers }];
            })
            .sort((a, b) => a.folder.localeCompare(b.folder)),
        }
      : brief,
    profilesAt: iso(map.profiles_at),
    updatedAt: iso(map.updated_at),
  };
}

/**
 * GET folder-map: where this workspace's new memories go. For a person or an agent with the read
 * scope: the landing folder, each folder of the map the caller may see with its one line, its
 * repositories and whether similarity may route there, and what the last tuning of the similarity
 * step found (precision, coverage and sample size on held-out memories). An agent reads it to
 * know which folder to name; a save that names none is placed by the router (route.ts).
 */
export async function getFolderMap(ctx: Ctx, caller: Caller): Promise<FolderMap> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const map = await readFolderMap(tx, ctx, caller);
    await recordAudit(tx, caller, {
      action: 'folder_map.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
    });
    return map;
  });
}
