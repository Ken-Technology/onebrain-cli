import { type Caller, MEMORY_KINDS, MEMORY_STATUSES, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Memory, MemoryKind } from '../types.ts';

const STATUSES: readonly string[] = MEMORY_STATUSES;
const KINDS: readonly string[] = MEMORY_KINDS;
/** The live memories: the two statuses search shows, and what a count means when none is asked for. */
export const LIVE_STATUSES: readonly Memory['status'][] = ['unreviewed', 'accepted'];

/** The statuses of a comma list, each once; the live two when none. GET memories' rule. */
function countedStatuses(value: string | undefined): Memory['status'][] {
  const asked = (value ?? '')
    .split(',')
    .map((status) => status.trim())
    .filter((status) => status !== '');
  if (asked.length === 0) return [...LIVE_STATUSES];
  if (asked.some((status) => !STATUSES.includes(status))) {
    throw new DomainError('invalid_request', `status is one of ${STATUSES.join(', ')}`);
  }
  return [...new Set(asked)] as Memory['status'][];
}

export type MemoryCounts = {
  /** Every memory counted below. */
  total: number;
  /** Each folder that itself holds some, by path; `folder` null is the caller's own with no folder. */
  places: { folder: string | null; count: number }[];
  /**
   * The workspace's first count of the memories it held before the counts existed is not done
   * (memory_counts_filling): until it is, every number here may read low, even 0.
   */
  counting: boolean;
};

/** The values of a list for `in (...)`. */
const inList = (values: readonly string[]) =>
  sql.join(
    values.map((one) => sql`${one}`),
    sql`, `,
  );

/**
 * The memories with access keys that the caller can read, as folder_node_id and count: what
 * memory_counts leaves out, for countMemories and GET tree to add (keyed_memory_counts,
 * packages/db/sql/376-access-apply.sql). An overruled memory may have no key left: memory_counts has
 * it then, and this does not.
 */
export function keyedCounts(statuses: readonly Memory['status'][], kind?: MemoryKind): SQL {
  return sql`
    select k.folder_node_id, k.count from keyed_memory_counts(array[${inList(statuses)}]::text[]) k
    ${kind === undefined ? sql`` : sql`where k.kind = ${kind}`}`;
}

/**
 * GET memories/counts: how many memories the caller may read, in all and for each folder that
 * holds some. The open ones come from memory_counts (sql/345-memory-counts.sql), which the triggers
 * on memories keep exact; those with access keys are counted live, as this caller
 * (sql/372-memory-counts-open.sql). So the number is the length of the caller's own list, and never
 * tells them that something is hidden. `status` is GET memories' comma list and defaults to the
 * live two; `kind` counts a memory with no kind as a fact, as the list filters it; `folder` takes
 * the folder and every folder under it, and one the caller cannot read answers as one that does not
 * exist. Row-level security shows a folder's counts to its readers and a person's own to that
 * person alone, so a total never counts a memory the list would not show. A deleted folder's
 * memories are not counted. With no `folder` the caller's own memories that have no folder are
 * counted too, as the place `folder: null`; a key limited to a path prefix counts inside it only,
 * and never those. Numbers and paths only: nothing is decrypted. `counting` is true while the
 * workspace's first count of the memories it held before the counts existed runs: the numbers may
 * read low.
 */
export async function countMemories(
  ctx: Ctx,
  caller: Caller,
  input: { folder?: string; status?: string; kind?: MemoryKind },
): Promise<MemoryCounts> {
  requireScope(caller, 'read');
  const statuses = countedStatuses(input.status);
  // The route's schema refuses this first; an MCP or direct caller reaches the check here.
  if (input.kind !== undefined && !KINDS.includes(input.kind)) {
    throw new DomainError('invalid_request', `kind is one of ${KINDS.join(', ')}`);
  }
  const folderPath = input.folder === undefined ? '' : normalizePath(input.folder);
  // The key's prefix on the typed path first: the same 403 whether the folder is there or not.
  if (folderPath !== '') requirePath(caller, folderPath);

  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // nothing here is decrypted
    // A deleted folder's memories count for nobody; a person's own are in no folder.
    const filters: SQL[] = [
      sql`(c.folder_node_id is null or (n.id is not null and n.deleted_at is null))`,
    ];
    let folderId: string | null = null;
    if (folderPath !== '') {
      const folder = await findNode(tx, caller, folderPath);
      if (!folder || folder.kind === 'file') {
        throw await pathNotFound(tx, caller, folderPath, 'Not found');
      }
      folderId = folder.id;
      // The folder and every folder under it: a person's own with no folder are in no folder.
      filters.push(sql`(n.id = ${folder.id} or n.ancestors @> array[${folder.id}]::uuid[])`);
    }
    const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '') || null;
    if (prefix !== null) {
      // Inside the prefix only; a memory with no folder has no path and is outside every prefix.
      filters.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
    }
    const rows = await tx.execute<{ folder: string | null; count: number }>(sql`
      select n.path as folder, sum(c.count)::int as count
        from (select o.folder_node_id, o.count
                from memory_counts o
               where o.workspace_id = ${caller.workspaceId} and o.status in (${inList(statuses)})
                 ${input.kind === undefined ? sql`` : sql`and o.kind = ${input.kind}`}
              union all
              ${keyedCounts(statuses, input.kind)}) c
        left join nodes n on n.workspace_id = ${caller.workspaceId} and n.id = c.folder_node_id
       where ${sql.join(filters, sql` and `)}
       group by n.path
      having sum(c.count) > 0
       order by n.path nulls last`);
    const places = rows.map((row) => ({ folder: row.folder, count: Number(row.count) }));
    const total = places.reduce((sum, place) => sum + place.count, 0);
    const counting = await countingMemories(tx);
    await recordAudit(tx, caller, {
      action: 'memory.count',
      resourceKind: 'memory',
      resourceId: folderId,
      detail: { total, places: places.length, statuses },
    });
    return { total, places, counting };
  });
}

/** Whether the caller's workspace's first count is still running (sql/345-memory-counts.sql). */
export async function countingMemories(tx: Tx): Promise<boolean> {
  const [row] = await tx.execute<{ on: boolean }>(sql`select memory_counts_filling() as on`);
  return row?.on === true;
}
