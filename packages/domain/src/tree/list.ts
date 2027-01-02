import { type Caller, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { isUuid } from '../ids.ts';
import { countingMemories, keyedCounts, LIVE_STATUSES } from '../memories/counts.ts';
import type { Ctx, Node, NodeRow } from '../types.ts';
import { findNode, normalizePath, toNodes } from './nodes.ts';
import { parseSensitivityFilter, parseTagFilter } from './tags.ts';

/** The most nodes one page holds, and the size of a paged call that names no limit. */
const PAGE_MAX = 500;

// The three orders, each ending in id so no two rows tie. 'n': one level, folders and skills
// first, then files, each by name. 'p': a recursive listing, by path. 'u': newest change first.
type Mode = 'n' | 'p' | 'u';
type Key =
  | { m: 'n'; g: 0 | 1; name: string; id: string }
  | { m: 'p'; path: string; id: string }
  | { m: 'u'; us: string; id: string };

const MICROS = /^\d{1,18}$/;
const badCursor = () => new DomainError('invalid_request', 'cursor is not valid');

// updated_at in microseconds since 1970. Postgres keeps microseconds and a JS Date milliseconds,
// so a cursor from toISOString() would skip or repeat nodes changed in the same millisecond. The
// one expression sorts, compares and builds the cursor.
const micros = sql<string>`(extract(epoch from ${nodes.updatedAt}) * 1000000)::bigint`;
const group = sql<number>`(case when ${nodes.kind} = 'file' then 1 else 0 end)`;
const ORDER: Record<Mode, SQL[]> = {
  n: [group, asc(nodes.name), asc(nodes.id)],
  p: [asc(nodes.path), asc(nodes.id)],
  u: [sql`${micros} desc`, asc(nodes.id)],
};

/** Today as the server counts it: the UTC date. The review dates are written against the same. */
const TODAY = sql`(now() at time zone 'utc')::date`;
/** review=soon: a review date from today to this many days ahead. */
const SOON_DAYS = 14;
/**
 * A text[] literal of checked values (no quote, comma or backslash), each quoted or a tag spelled null would
 * be a null.
 */
const textArray = (values: readonly string[]) => `{${values.map((v) => `"${v}"`).join(',')}}`;

/**
 * The tag, sensitivity and review conditions, checked before reading. tag: all of the list; sensitivity: any;
 * review: due, soon (14 days) or none, files only. node_meta shows only readable nodes' rows.
 */
function metaConditions(input: { tag?: string; sensitivity?: string; review?: string }): SQL[] {
  const tags = parseTagFilter(input.tag);
  const sensitivities = parseSensitivityFilter(input.sensitivity);
  const review = input.review;
  if (review !== undefined && review !== 'due' && review !== 'soon' && review !== 'none') {
    throw new DomainError('invalid_request', 'review is due, soon or none');
  }
  const has = (condition: SQL) =>
    sql`exists (select 1 from node_meta m where m.node_id = ${nodes.id} and ${condition})`;
  const conditions: SQL[] = [];
  if (tags.length > 0) conditions.push(has(sql`m.tags @> ${textArray(tags)}::text[]`));
  if (sensitivities.length > 0) {
    conditions.push(has(sql`m.sensitivity = any(${textArray(sensitivities)}::text[])`));
  }
  // Files only, as GET analytics/review counts them: a folder's review date is not a file's.
  const file = sql`${nodes.kind} = 'file'`;
  if (review === 'due') {
    conditions.push(file, has(sql`m.review_by < ${TODAY}`));
  } else if (review === 'soon') {
    conditions.push(
      file,
      has(sql`m.review_by between ${TODAY} and ${TODAY} + ${sql.raw(String(SOON_DAYS))}`),
    );
  } else if (review === 'none') {
    conditions.push(file, sql`not ${has(sql`m.review_by is not null`)}`);
  }
  return conditions;
}

/** The cursor: base64url of a small JSON object naming its order and the last row's sort key. */
const encode = (key: Key) => Buffer.from(JSON.stringify(key)).toString('base64url');

function decode(cursor: string, mode: Mode): Key {
  let key: Record<string, unknown> | null;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (typeof key !== 'object' || key === null || key.m !== mode) throw badCursor();
  const id = key.id;
  if (typeof id !== 'string' || !isUuid(id)) throw badCursor();
  if (mode === 'n' && (key.g === 0 || key.g === 1) && typeof key.name === 'string') {
    return { m: 'n', g: key.g, name: key.name, id };
  }
  if (mode === 'p' && typeof key.path === 'string') return { m: 'p', path: key.path, id };
  if (mode === 'u' && typeof key.us === 'string' && MICROS.test(key.us)) {
    return { m: 'u', us: key.us, id };
  }
  throw badCursor();
}

function keyOf(row: NodeRow, us: string, mode: Mode): Key {
  if (mode === 'n') return { m: 'n', g: row.kind === 'file' ? 1 : 0, name: row.name, id: row.id };
  if (mode === 'p') return { m: 'p', path: row.path, id: row.id };
  return { m: 'u', us, id: row.id };
}

/** The rows after the cursor's row, in its order. */
function after(key: Key): SQL {
  if (key.m === 'n') {
    return sql`(${group}, ${nodes.name}, ${nodes.id}) > (${key.g}::int, ${key.name}, ${key.id}::uuid)`;
  }
  if (key.m === 'p') return sql`(${nodes.path}, ${nodes.id}) > (${key.path}, ${key.id}::uuid)`;
  return sql`(${micros} < ${key.us}::bigint or (${micros} = ${key.us}::bigint and ${nodes.id} > ${key.id}::uuid))`;
}

/**
 * Readable files at any depth per folder and skill, without version 0 or deleted ones, in one statement. `&&`
 * uses nodes_ancestors_idx; unnest says which listed folder each is under. Files keep null.
 */
async function withFileCounts(tx: Tx, caller: Caller, children: Node[]): Promise<Node[]> {
  const ids = children.filter((node) => node.kind !== 'file').map((node) => node.id);
  if (ids.length === 0) {
    return children;
  }
  const list = `{${ids.join(',')}}`;
  const rows = await tx.execute<{ folder_id: string; files: number }>(sql`
    select a.id as folder_id, count(*)::int as files
      from nodes d cross join lateral unnest(d.ancestors) as a(id)
     where d.workspace_id = ${caller.workspaceId}
       and d.ancestors && ${list}::uuid[]
       and a.id = any(${list}::uuid[])
       and d.kind = 'file' and d.deleted_at is null and coalesce(d.current_version, 0) > 0
     group by a.id`);
  const counts = new Map([...rows].map((row) => [row.folder_id, Number(row.files)]));
  return children.map((node) =>
    node.kind === 'file' ? node : { ...node, fileCount: counts.get(node.id) ?? 0 },
  );
}

/**
 * Live memories per folder and skill at any depth, one statement: memory_counts plus the access-keyed ones
 * the caller reads, so it is what they can list and never says something is hidden. Summed by folder before
 * adding, or a page read every count row. Unreadable and deleted folders add nothing. Files keep null.
 */
async function withMemoryCounts(tx: Tx, caller: Caller, children: Node[]): Promise<Node[]> {
  const ids = children.filter((node) => node.kind !== 'file').map((node) => node.id);
  if (ids.length === 0) {
    return children;
  }
  const list = `{${ids.join(',')}}`;
  const byFolder = (counts: SQL) => sql`
    select a.id as folder_id, sum(c.count) as count
      from (${counts}) c
      join nodes d on d.workspace_id = ${caller.workspaceId} and d.id = c.folder_node_id
      cross join lateral unnest(d.ancestors || d.id) as a(id)
     where d.deleted_at is null
       and (d.id = any(${list}::uuid[]) or d.ancestors && ${list}::uuid[])
       and a.id = any(${list}::uuid[])
     group by a.id`;
  const open = sql`
    select o.folder_node_id, o.count from memory_counts o
     where o.workspace_id = ${caller.workspaceId} and o.status in ('unreviewed', 'accepted')`;
  const rows = await tx.execute<{ folder_id: string; memories: number }>(sql`
    select p.folder_id, sum(p.count)::int as memories
      from (${byFolder(open)} union all ${byFolder(keyedCounts(LIVE_STATUSES))}) p
     group by p.folder_id`);
  const counts = new Map([...rows].map((row) => [row.folder_id, Number(row.memories)]));
  return children.map((node) =>
    node.kind === 'file' ? node : { ...node, memoryCount: Math.max(counts.get(node.id) ?? 0, 0) },
  );
}

/**
 * GET tree. With only a path: the node (null at the root) and its children, folders and skills first then
 * files by name, as folder import and MCP's list read it. `recursive`: all nodes below by path. `kind`
 * filters; `sort=updated` newest first. With recursive, limit or cursor it is paged, at most 500 a page; any
 * other call answers nextCursor null.
 *
 * `counts` (one level) gives folder and skill children their readable file and memory counts. A file at
 * version 0 is never listed and 404s by path. A prefix-limited key cannot list the root. `tag`, `sensitivity`
 * and `review` filter children only.
 */
export async function listTree(
  ctx: Ctx,
  caller: Caller,
  input: {
    path: string;
    recursive?: boolean;
    kind?: 'file' | 'folder';
    counts?: boolean;
    sort?: 'name' | 'updated';
    limit?: number;
    cursor?: string;
    tag?: string; // a comma list, checked here too for the MCP and direct callers
    sensitivity?: string; // a comma list
    review?: 'due' | 'soon' | 'none';
  },
): Promise<{
  node: Node | null;
  children: Node[];
  nextCursor?: string | null;
  countingMemories?: boolean;
}> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  const recursive = input.recursive === true;
  if (recursive && input.counts === true) {
    throw new DomainError('invalid_request', 'counts is for one level: leave out recursive');
  }
  const mode: Mode = input.sort === 'updated' ? 'u' : recursive ? 'p' : 'n';
  const paged = recursive || input.limit !== undefined || input.cursor !== undefined;
  const size = Math.min(Math.max(input.limit ?? PAGE_MAX, 1), PAGE_MAX);
  const from = input.cursor ? decode(input.cursor, mode) : null;
  const metaWhere = metaConditions(input);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Nothing here is decrypted, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    const node = path === '' ? null : await findNode(tx, caller, path);
    if (path !== '' && (!node || (node.kind === 'file' && !node.currentVersion))) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const where: (SQL | undefined)[] = [
      eq(nodes.workspaceId, caller.workspaceId),
      isNull(nodes.deletedAt),
      // A file at version 0 is a pending proposal for a new file: GET files answers 404 for it.
      sql`(${nodes.kind} <> 'file' or coalesce(${nodes.currentVersion}, 0) > 0)`,
    ];
    if (node) {
      // Everything under a node shares its visibility and, under me/, its owner. ancestors @> is
      // what nodes_ancestors_idx (GIN) serves.
      where.push(
        recursive
          ? sql`${nodes.ancestors} @> array[${node.id}::uuid]`
          : eq(nodes.parentId, node.id),
      );
    } else {
      if (!recursive) {
        where.push(isNull(nodes.parentId));
      }
      // The shared nodes and the caller's own under me, the only private ones they may list.
      where.push(or(eq(nodes.visibility, 'workspace'), eq(nodes.ownerPrincipalId, caller.actsAs)));
    }
    if (input.kind === 'file') {
      where.push(eq(nodes.kind, 'file'));
    } else if (input.kind === 'folder') {
      where.push(inArray(nodes.kind, ['folder', 'skill']));
    }
    if (from) {
      where.push(after(from));
    }
    where.push(...metaWhere);
    const query = tx
      .select({ row: nodes, us: sql<string>`${micros}::text` })
      .from(nodes)
      .where(and(...where))
      .orderBy(...ORDER[mode])
      .$dynamic();
    const rows = paged ? await query.limit(size + 1) : await query;
    const page = paged ? rows.slice(0, size) : rows;
    const last = page.at(-1);
    const nextCursor =
      paged && rows.length > size && last ? encode(keyOf(last.row, last.us, mode)) : null;
    const listed = page.map(({ row }) => row);
    const shaped = await toNodes(tx, node ? [node, ...listed] : listed);
    const self = node ? (shaped.find((item) => item.id === node.id) ?? null) : null;
    if (node && !self) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const uncounted = shaped
      .filter((item) => item.id !== node?.id)
      .map((item) => ({ ...item, fileCount: null, memoryCount: null }));
    const children =
      input.counts === true
        ? await withMemoryCounts(tx, caller, await withFileCounts(tx, caller, uncounted))
        : uncounted;
    // With counts: whether the workspace's first count is still running, so memoryCount may read
    // low (countMemories' counting). Read before the event, the transaction's last statement.
    const counting = input.counts === true ? await countingMemories(tx) : undefined;
    await recordAudit(tx, caller, {
      action: 'tree.list',
      resourceKind: 'folder',
      resourceId: node?.id ?? null,
      detail: { count: children.length, ...(recursive ? { recursive: true } : {}) },
    });
    return {
      node: self ? { ...self, fileCount: null, memoryCount: null } : null,
      children,
      nextCursor,
      ...(counting === undefined ? {} : { countingMemories: counting }),
    };
  });
}
