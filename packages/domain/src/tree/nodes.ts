import { type Caller, nodes, type Tx } from '@onebrain/db';
import { and, eq, getTableColumns, isNull, type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { type AccessLevel, assertCanWrite } from '../access/index.ts';
import { DomainError } from '../errors.ts';
import type { Node, NodeRow, Original, Ref, Sensitivity } from '../types.ts';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_PATH = 1024;

/**
 * A path minus end slashes and whitespace, '' for root. Segments are [A-Za-z0-9][A-Za-z0-9._-]*, case kept.
 * Else invalid_request: spaces, '..', leading dot, empty segment, over 1,024 characters.
 */
export function normalizePath(path: string): string {
  const trimmed = path.replace(/^[\s/]+|(?<![\s/])[\s/]+$/g, '');
  if (trimmed === '') {
    return '';
  }
  if (trimmed.length > MAX_PATH || !trimmed.split('/').every((segment) => SEGMENT.test(segment))) {
    throw new DomainError(
      'invalid_request',
      'A path is letters, digits, dots, underscores and hyphens between slashes, each part starting with a letter or digit, at most 1,024 characters',
    );
  }
  return trimmed;
}

/**
 * Private exactly when `me` or under it: owned by the caller's actsAs; every other node is shared
 * (nodes_private_path_check).
 */
export function isPrivatePath(path: string): boolean {
  return path === 'me' || path.startsWith('me/');
}

// A workspace-owned agent acts for nobody: a private node it wrote would belong to no person, and
// no one could ever see it. So it has no me/.
export const isWorkspaceAgent = (caller: Caller): boolean =>
  caller.kind === 'agent' && caller.ownerPrincipalId === null;

/**
 * Throws invalid_request for a workspace-owned agent: anything private to it (a memory or a source
 * with no folder) would belong to no person, and no one could ever see it.
 */
// The command knows by "no private" that to send the session again is no use (commands/capture.ts).
export function assertHasPrivate(caller: Caller): void {
  if (isWorkspaceAgent(caller)) {
    throw new DomainError('invalid_request', 'A workspace agent has no private files');
  }
}

/** Throws invalid_request when a workspace-owned agent reaches a path under me/. */
export function assertPrivateAllowed(caller: Caller, path: string): void {
  if (isPrivatePath(path)) {
    assertHasPrivate(caller);
  }
}

// The nodes at a path the caller may see: its own private ones under me/, shared ones elsewhere.
const visibleAt = (caller: Caller, path: string): SQL =>
  isPrivatePath(path)
    ? (and(eq(nodes.visibility, 'private'), eq(nodes.ownerPrincipalId, caller.actsAs)) as SQL)
    : eq(nodes.visibility, 'workspace');

// Every column of nodes, decoded as the table decodes it, for a read whose rows come from a
// function named "nodes" in the query and not from the table.
const NODE_COLUMNS = Object.fromEntries(
  Object.entries(getTableColumns(nodes)).map(([key, column]) => [
    key,
    sql`${column}`.mapWith(column),
  ]),
) as { [K in keyof NodeRow]: SQL<NodeRow[K]> };

/**
 * The live node at a normalized path that the caller sees: for a private path only their own, never
 * another's. Null for a workspace agent under me/. Inside withPrincipal. Reads through node_at
 * (102-readable-once.sql), one row by index, as the policy would cost the whole readable set.
 */
export async function findNode(tx: Tx, caller: Caller, path: string): Promise<NodeRow | null> {
  if (isPrivatePath(path) && isWorkspaceAgent(caller)) {
    return null;
  }
  const rows = await tx
    .select(NODE_COLUMNS)
    .from(sql`node_at(${path}, ${isPrivatePath(path)}) as ${nodes}`)
    .where(and(eq(nodes.path, path), isNull(nodes.deletedAt), visibleAt(caller, path)))
    .limit(1);
  return rows[0] ?? null;
}

type NewNode = Omit<typeof nodes.$inferInsert, 'workspaceId' | 'ownerPrincipalId' | 'visibility'>;

/**
 * Inserts a node owned by actsAs, visibility from the path. On a taken path returns the node if visible, else
 * not_found, so a conflict never reveals a hidden one. A workspace agent under me/ gets invalid_request. An
 * own `id` tells the two apart.
 *
 * No RETURNING: it would check the new row against the read policy, building the whole readable set, which
 * refuses nothing here. findNode refuses a written but unreadable row, so let that error end the transaction.
 */
export async function insertNode(tx: Tx, caller: Caller, values: NewNode): Promise<NodeRow> {
  assertPrivateAllowed(caller, values.path);
  await tx
    .insert(nodes)
    .values({
      ...values,
      workspaceId: caller.workspaceId,
      ownerPrincipalId: caller.actsAs,
      visibility: isPrivatePath(values.path) ? 'private' : 'workspace',
    })
    .onConflictDoNothing();
  const found = await findNode(tx, caller, values.path);
  if (!found) {
    throw await pathNotFound(tx, caller, values.path, `No such folder: ${values.path}`);
  }
  return found;
}

/**
 * The folder at this path, creating missing ancestors with the visibility their paths give; the root has no
 * row, do not pass ''. It starts at the deepest visible prefix, so a grant under a restricted folder works; a
 * hidden folder at root gives not_found. Outside me/ it checks write access there before creating; under me/
 * nothing.
 */
export async function ensureFolder(tx: Tx, caller: Caller, path: string): Promise<NodeRow> {
  const names = path.split('/');
  let parent: NodeRow | null = null;
  let depth = names.length;
  while (depth > 0) {
    parent = await findNode(tx, caller, names.slice(0, depth).join('/'));
    if (parent) break;
    depth -= 1;
  }
  if (parent?.kind === 'file') {
    throw new DomainError('invalid_request', `${parent.path} is a file, not a folder`);
  }
  if (depth < names.length && !isPrivatePath(path)) {
    await assertCanWrite(tx, caller, parent?.id ?? null);
  }
  for (const name of names.slice(depth)) {
    const current: string = parent ? `${parent.path}/${name}` : name;
    const node: NodeRow = await insertNode(tx, caller, {
      parentId: parent?.id ?? null,
      kind: 'folder',
      name,
      path: current,
      ancestors: parent ? [...parent.ancestors, parent.id] : [],
      access: 'open',
      writePolicy: 'inherit',
    });
    if (node.kind === 'file') {
      throw new DomainError('invalid_request', `${current} is a file, not a folder`);
    }
    parent = node;
  }
  return parent as NodeRow;
}

/** What a Node says beyond its row. */
export type NodeFacts = {
  level: AccessLevel;
  restricted: boolean;
  owner: Ref | null;
  sizeBytes: number | null;
  tags: string[];
  sensitivity: Sensitivity | null;
  reviewBy: string | null; // YYYY-MM-DD
  original: Original | null; // the original of the current version; null for a folder or a skill
};

/** The Node a route returns for a nodes row and the facts loadNodeFacts read for it. */
export function toNode(row: NodeRow, facts: NodeFacts): Node {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    path: row.path,
    visibility: row.visibility,
    access: row.access,
    writePolicy: row.writePolicy,
    currentVersion: row.currentVersion,
    updatedAt: row.updatedAt.toISOString(),
    owner: facts.owner,
    level: facts.level,
    restricted: facts.restricted,
    sizeBytes: facts.sizeBytes,
    original: facts.original,
    tags: facts.tags,
    sensitivity: facts.sensitivity,
    reviewBy: facts.reviewBy,
  };
}

/**
 * Many nodes' facts in one call (node_facts_meta, no policy reads): the caller's level, restricted, owner,
 * current size, tags, sensitivity, review date and original, plus owner name ('unknown' if unreadable). Never
 * the description. A node hidden since its read gets no entry. Inside withPrincipal, before recordAudit.
 */
export async function loadNodeFacts(tx: Tx, ids: string[]): Promise<Map<string, NodeFacts>> {
  if (ids.length === 0) {
    return new Map();
  }
  // review_by as YYYY-MM-DD text, whatever the session's DateStyle: never a Date at local midnight.
  const rows = await tx.execute<{
    id: string;
    level: AccessLevel;
    restricted: boolean;
    owner_id: string;
    owner_name: string | null;
    size_bytes: number | null;
    tags: string[] | null;
    sensitivity: Sensitivity | null;
    review_by: string | null;
    original_version: number | null;
    original_media_type: string | null;
    original_size_bytes: number | null;
  }>(sql`
    select f.id, f.level, f.restricted, f.owner_id, p.display_name as owner_name, f.size_bytes,
           f.tags, f.sensitivity, to_char(f.review_by, 'YYYY-MM-DD') as review_by, f.original_version,
           f.original_media_type, f.original_size_bytes
    from node_facts_meta(${`{${ids.join(',')}}`}::uuid[]) f
    left join principals p on p.id = f.owner_id`);
  const facts = new Map<string, NodeFacts>();
  for (const row of rows) {
    facts.set(row.id, {
      level: row.level,
      restricted: row.restricted,
      owner: { id: row.owner_id, displayName: row.owner_name ?? 'unknown' },
      sizeBytes: row.size_bytes,
      tags: row.tags ?? [],
      sensitivity: row.sensitivity,
      reviewBy: row.review_by,
      original:
        row.original_version === null
          ? null
          : {
              version: Number(row.original_version),
              mediaType: row.original_media_type as string,
              sizeBytes: Number(row.original_size_bytes),
            },
    });
  }
  return facts;
}

/** The Nodes for these rows, in their order. A row hidden since it was read is left out. */
export async function toNodes(tx: Tx, rows: NodeRow[]): Promise<Node[]> {
  const facts = await loadNodeFacts(
    tx,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const found = facts.get(row.id);
    return found ? [toNode(row, found)] : [];
  });
}
