import { type Caller, nodes, withPrincipal } from '@onebrain/db';
import { and, asc, desc, eq, isNull, or, type SQL, sql } from 'drizzle-orm';
import { idNotFound, pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, withFieldDecrypter } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { isUuid, namingOnlyReadable, visibleTo } from '../memories/shape.ts';
import type { Ctx, Graph, GraphEdge, GraphNode, Memory } from '../types.ts';
import { findNode, normalizePath } from './nodes.ts';

/** The graph's caps. Past any of them the reply says truncated. */
export const GRAPH_DEFAULT_NODES = 300;
export const GRAPH_MIN_NODES = 50;
export const GRAPH_MAX_NODES = 1_000;
export const GRAPH_MAX_RELATED = 2_000;
export const GRAPH_MAX_TARGET_ROWS = 50_000;
const MEMORIES_DEFAULT = 20;
const MEMORIES_MAX = 50;

type Row = {
  id: string;
  kind: GraphNode['kind'];
  name: string;
  path: string;
  ancestors: string[];
};
const COLUMNS = {
  id: nodes.id,
  kind: nodes.kind,
  name: nodes.name,
  path: nodes.path,
  ancestors: nodes.ancestors,
};

/** A whole number in [min, max]; the default for anything that is not a whole number. */
function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  const asked = Number(value ?? fallback);
  return Number.isInteger(asked) ? Math.min(Math.max(asked, min), max) : fallback;
}

/** A uuid[] literal bound as one parameter, as tree/list.ts's withFileCounts binds its ids. */
const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

/** String order, not the locale's: the same order as Array.prototype.sort. */
const order = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/** A live node: not deleted, and not a file at version 0 (a pending proposal for a new file). */
const live = (caller: Caller) =>
  and(
    eq(nodes.workspaceId, caller.workspaceId),
    isNull(nodes.deletedAt),
    sql`(${nodes.kind} <> 'file' or coalesce(${nodes.currentVersion}, 0) > 0)`,
  );

/**
 * The memories shown, `m` joined to its folder `n`: unreviewed or accepted, visible to the caller, folder not
 * deleted, and inside a key's path prefix (a private memory has no path, so it is outside).
 */
function shownMemory(caller: Caller): SQL {
  const parts: SQL[] = [
    sql`m.status in ('unreviewed', 'accepted')`,
    visibleTo(caller),
    sql`(m.folder_node_id is null or n.deleted_at is null)`,
  ];
  if (caller.pathPrefix) {
    const prefix = caller.pathPrefix.replace(/(?<!\/)\/+$/, '');
    parts.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
  }
  return sql.join(parts, sql` and `);
}

/**
 * `related` edges: one per pair of nodes a memory cites, weighted by shared memories, heaviest first, then
 * `from` (the smaller id), then `to`. A pair is keyed by the ids' places in string order, so key order is that.
 */
export function relatedEdges(rows: readonly { memory_id: string; node_id: string }[]): GraphEdge[] {
  const byMemory = new Map<string, Set<string>>();
  for (const row of rows) {
    const cited = byMemory.get(row.memory_id);
    if (cited) cited.add(row.node_id);
    else byMemory.set(row.memory_id, new Set([row.node_id]));
  }
  const ids = [...new Set(rows.map((row) => row.node_id))].sort(order);
  const place = new Map(ids.map((id, i) => [id, i]));
  const size = ids.length;
  const weights = new Map<number, number>();
  for (const cited of byMemory.values()) {
    const at = [...cited].map((id) => place.get(id) as number).sort((x, y) => x - y);
    for (let i = 0; i < at.length; i += 1) {
      for (let j = i + 1; j < at.length; j += 1) {
        const key = (at[i] as number) * size + (at[j] as number);
        weights.set(key, (weights.get(key) ?? 0) + 1);
      }
    }
  }
  return [...weights]
    .sort(([x, xWeight], [y, yWeight]) => yWeight - xWeight || x - y)
    .map(([key, weight]) => ({
      from: ids[Math.floor(key / size)] as string,
      to: ids[key % size] as string,
      kind: 'related' as const,
      weight,
    }));
}

/** The id of the nearest ancestor of `row` that is drawn, or null. */
function nearestDrawn(row: Row, drawn: Map<string, Row>): string | null {
  for (let i = row.ancestors.length - 1; i >= 0; i -= 1) {
    const id = row.ancestors[i] as string;
    if (drawn.has(id)) return id;
  }
  return null;
}

/**
 * GET graph: the readable nodes under `folder`, newest change first, with the ancestors that connect them and
 * `folder` itself, at most `limit`. `contains` edges from the nearest drawn ancestor; the 2,000 heaviest
 * `related` edges. Every read runs as the caller.
 */
export async function getGraph(
  ctx: Ctx,
  caller: Caller,
  input: { folder?: string; limit?: number },
): Promise<Graph> {
  requireScope(caller, 'read');
  const path = normalizePath(input.folder ?? '');
  requirePath(caller, path);
  const limit = clamp(input.limit, GRAPH_DEFAULT_NODES, GRAPH_MIN_NODES, GRAPH_MAX_NODES);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Nothing here is decrypted, so nothing else would refuse a revoked workspace (as GET tree).
    await assertKeyActive(tx, caller.workspaceId);
    const folder = path === '' ? null : await findNode(tx, caller, path);
    if (path !== '' && (!folder || folder.kind === 'file')) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const under = folder
      ? // Everything under a node shares its visibility; nodes_ancestors_idx (GIN) serves @>.
        sql`${nodes.ancestors} @> array[${folder.id}::uuid]`
      : // The shared nodes and the caller's own under me/, as GET tree at the root.
        or(eq(nodes.visibility, 'workspace'), eq(nodes.ownerPrincipalId, caller.actsAs));
    const newest: Row[] = await tx
      .select(COLUMNS)
      .from(nodes)
      .where(and(live(caller), under))
      .orderBy(desc(nodes.updatedAt), asc(nodes.id))
      .limit(limit + 1);

    // A node's ancestors below the view's folder: what the picture must hold to connect it.
    const below = (row: Row) =>
      folder ? row.ancestors.slice(row.ancestors.indexOf(folder.id) + 1) : row.ancestors;
    const listed = new Set(newest.map((row) => row.id));
    const wanted = [...new Set(newest.flatMap(below))].filter((id) => !listed.has(id));
    // Row-level security leaves out an ancestor the caller cannot read: it is not drawn.
    const ancestors: Row[] =
      wanted.length === 0
        ? []
        : await tx
            .select(COLUMNS)
            .from(nodes)
            .where(and(live(caller), sql`${nodes.id} = any(${uuidArray(wanted)}::uuid[])`));
    const byId = new Map<string, Row>([...ancestors, ...newest].map((row) => [row.id, row]));

    // The view's folder, then each node newest first after its missing ancestors, while the
    // total stays within limit. A Map keeps that order, so a parent comes before its children.
    const drawn = new Map<string, Row>();
    if (folder) {
      const { id, kind, name, path: at, ancestors: up } = folder;
      drawn.set(id, { id, kind, name, path: at, ancestors: up });
    }
    let truncated = newest.length > limit;
    for (const row of newest) {
      const add = [...below(row), row.id].filter((id) => byId.has(id) && !drawn.has(id));
      if (drawn.size + add.length > limit) {
        truncated = true;
        break;
      }
      for (const id of add) drawn.set(id, byId.get(id) as Row);
    }

    const ids = [...drawn.keys()];
    const list = uuidArray(ids);
    // How many memories bear on each drawn node, in any state. memory_targets_node_state_idx
    // serves the node list; the policy keeps a row only when the caller reads both ends.
    const counted =
      ids.length === 0
        ? []
        : await tx.execute<{ node_id: string; n: number }>(sql`
            select t.node_id, count(*)::int as n
              from memory_targets t
              join memories m on m.id = t.memory_id and m.workspace_id = t.workspace_id
              left join nodes n on n.id = m.folder_node_id
             where t.workspace_id = ${caller.workspaceId} and t.node_id = any(${list}::uuid[])
               and ${shownMemory(caller)}
             group by t.node_id`);
    const memories = new Map([...counted].map((row) => [row.node_id, Number(row.n)]));

    // The cited rows of the drawn nodes, by memory, one more than the cap to know it was passed.
    const cited =
      ids.length === 0
        ? []
        : await tx.execute<{ memory_id: string; node_id: string }>(sql`
            select t.memory_id, t.node_id
              from memory_targets t
              join memories m on m.id = t.memory_id and m.workspace_id = t.workspace_id
              left join nodes n on n.id = m.folder_node_id
             where t.workspace_id = ${caller.workspaceId} and t.node_id = any(${list}::uuid[])
               and t.state = 'cited' and ${shownMemory(caller)}
             order by t.memory_id, t.node_id
             limit ${GRAPH_MAX_TARGET_ROWS + 1}`);
    if (cited.length > GRAPH_MAX_TARGET_ROWS) truncated = true;
    const related = relatedEdges([...cited].slice(0, GRAPH_MAX_TARGET_ROWS));
    if (related.length > GRAPH_MAX_RELATED) truncated = true;

    const graphNodes: GraphNode[] = [...drawn.values()].map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      path: row.path,
      parent: nearestDrawn(row, drawn),
      memories: memories.get(row.id) ?? 0,
    }));
    const edges: GraphEdge[] = [
      ...graphNodes.flatMap((node) =>
        node.parent === null
          ? []
          : [{ from: node.parent, to: node.id, kind: 'contains' as const, weight: 1 }],
      ),
      ...related.slice(0, GRAPH_MAX_RELATED),
    ];
    await recordAudit(tx, caller, {
      action: 'tree.graph',
      resourceKind: 'folder',
      resourceId: folder?.id ?? null,
      detail: { nodes: graphNodes.length, edges: edges.length, truncated },
    });
    return { nodes: graphNodes, edges, truncated };
  });
}

type MemoryRow = {
  id: string;
  text_enc: Uint8Array;
  status: Memory['status'];
  valid_from: string;
  valid_to: string | null;
  supersedes_id: string | null;
  kind: Memory['kind'];
  created_at: string;
  folder_node_id: string | null;
  folder: string | null;
  folder_visibility: Memory['visibility'] | null;
  source_kind: string | null;
  source_ref: string | null;
  author_id: string;
  author_name: string | null;
  obo_id: string | null;
  obo_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
};

const iso = (value: string | Date) => new Date(value).toISOString();

/** One row as GET memories shapes it (a copy of memories/list.ts toMemory, which is not exported). */
function toMemory(row: MemoryRow, text: string): Memory {
  return {
    id: row.id,
    text,
    folder: row.folder,
    // A folder memory is as visible as its folder; one with no folder is private to its owner.
    visibility: row.folder_node_id ? (row.folder_visibility ?? 'workspace') : 'private',
    status: row.status,
    validFrom: iso(row.valid_from),
    validTo: row.valid_to ? iso(row.valid_to) : null,
    supersedesId: row.supersedes_id,
    kind: row.kind,
    source: row.source_kind ? { kind: row.source_kind, ref: row.source_ref } : null,
    // 'unknown' for a principal the caller cannot see, as loadMemory does.
    author: { id: row.author_id, displayName: row.author_name ?? 'unknown' },
    onBehalfOf: row.obo_id ? { id: row.obo_id, displayName: row.obo_name ?? 'unknown' } : null,
    decidedBy: row.decided_by
      ? { id: row.decided_by, displayName: row.decided_by_name ?? 'unknown' }
      : null,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    createdAt: iso(row.created_at),
    // Evidence quotes come with GET memories/{id} only.
    evidence: [],
  };
}

/**
 * GET graph/memories: the memories that bear on a node, best score first. A row only when the caller reads
 * both (97-memory-targets-policy.sql). An unreadable node answers as a missing one.
 */
export async function listGraphMemories(
  ctx: Ctx,
  caller: Caller,
  input: { node: string; limit?: number },
): Promise<{ data: Memory[] }> {
  requireScope(caller, 'read');
  const limit = clamp(input.limit, MEMORIES_DEFAULT, 1, MEMORIES_MAX);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing node decrypts nothing
    if (!isUuid(input.node)) throw idNotFound('Not found');
    const [node] = await tx
      .select({ id: nodes.id, kind: nodes.kind, path: nodes.path })
      .from(nodes)
      .where(
        and(
          live(caller),
          eq(nodes.id, input.node),
          // Never another person's private node, whatever the policies allow (as findNode).
          or(eq(nodes.visibility, 'workspace'), eq(nodes.ownerPrincipalId, caller.actsAs)),
        ),
      )
      .limit(1);
    if (!node) throw idNotFound('Not found');
    try {
      requirePath(caller, node.path);
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing node, as getMemory does.
      if (error instanceof DomainError && error.code === 'insufficient_scope') {
        throw idNotFound('Not found');
      }
      throw error;
    }
    const found = await tx.execute<MemoryRow>(sql`
      select m.id, m.text_enc, m.status, m.valid_from, m.valid_to, m.supersedes_id, m.kind,
             m.created_at, m.folder_node_id, n.path as folder, n.visibility as folder_visibility,
             s.kind as source_kind, s.external_ref as source_ref,
             m.author_principal_id as author_id, au.display_name as author_name,
             m.on_behalf_of as obo_id, ob.display_name as obo_name,
             m.decided_by, dc.display_name as decided_by_name, m.decided_at
        from memory_targets t
        join memories m on m.id = t.memory_id and m.workspace_id = t.workspace_id
        left join nodes n on n.id = m.folder_node_id
        left join source_items s on s.id = m.source_item_id
        left join principals au on au.id = m.author_principal_id
        left join principals ob on ob.id = m.on_behalf_of
        left join principals dc on dc.id = m.decided_by
       where t.workspace_id = ${caller.workspaceId} and t.node_id = ${node.id}
         and ${shownMemory(caller)}
       order by t.score desc, m.created_at desc, m.id desc
       limit ${limit}`);
    const rows = await namingOnlyReadable(tx, caller, found);
    const data =
      rows.length === 0
        ? []
        : await withFieldDecrypter(tx, ctx, caller.workspaceId, (decrypt) =>
            rows.map((row) => toMemory(row, decrypt('memories.text_enc', row.id, row.text_enc))),
          );
    await recordAudit(tx, caller, {
      action: 'tree.graph.memories',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: { count: data.length },
    });
    return { data };
  });
}
