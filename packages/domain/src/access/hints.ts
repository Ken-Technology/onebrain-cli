import { type Caller, nodes, type Tx } from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import { findNode } from '../tree/nodes.ts';
import { explainAccess } from './explain.ts';

/*
 * The `access` field of three refusals (AMEM-107, the caller's side). A 404's field is built only
 * from the path the caller typed and the folders of it they can already read, so it is the same,
 * byte for byte, for a hidden path and a missing one once the typed path is replaced: the leak
 * pack (apps/api/test/acceptance/61-leaks.test.ts) holds that. A 403 forbidden carries the
 * caller's own explanation of a node they can see. The field of a 403 insufficient_scope is built
 * where it is thrown, in agents/scopes.ts. Only function declarations and string constants here:
 * tree/nodes.ts imports this file and this file imports it back (findNode).
 */

const ID_HINT =
  'Nothing readable with this id. It does not exist, or it sits where you cannot read.';

/** not_found for a memory or an improvement by id: the same hint whether it is hidden, missing or not an id. */
export function idNotFound(message: string): DomainError {
  return new DomainError('not_found', message, { access: { hint: ID_HINT } });
}

/**
 * not_found for a path, with the `access` field of a 404: how far down the path the caller reads,
 * and a hint. `path` is the normalized path the caller typed, or for a write into a hidden folder
 * the folder that could not be created (insertNode).
 */
export async function pathNotFound(
  tx: Tx,
  caller: Caller,
  path: string,
  message: string,
): Promise<DomainError> {
  const upTo = await readableUpTo(tx, caller, path);
  return new DomainError('not_found', message, {
    access: {
      readableUpTo: upTo,
      hint: `Nothing readable at ${shown(path)}. It does not exist, or you have no access to it. You can read down to ${shown(upTo)}. If it should exist, ask a workspace admin for view access.`,
    },
  });
}

/**
 * The deepest folder above `path` the caller can read, '' (the top) when there is none. Only the
 * folders of the typed path are looked at, deepest first, each through findNode: row-level
 * security and the me/ rule decide, as for any read. The path itself is never looked at: whether
 * it is there is what a 404 does not say. A key limited to a prefix is shown no folder above it.
 */
async function readableUpTo(tx: Tx, caller: Caller, path: string): Promise<string> {
  const names = path.split('/');
  for (let depth = names.length - 1; depth > 0; depth -= 1) {
    const folder = names.slice(0, depth).join('/');
    if (!insidePrefix(caller, folder)) break;
    const node = await findNode(tx, caller, folder);
    if (node !== null && node.kind !== 'file') return folder;
  }
  return '';
}

// requirePath's rule (agents/scopes.ts) as a test: the key's prefix itself or a path under it.
function insidePrefix(caller: Caller, path: string): boolean {
  const prefix = caller.pathPrefix;
  return !prefix || path === prefix || path.startsWith(`${prefix}/`);
}

// The top of the workspace is the path ''. A hint names it in words.
function shown(path: string): string {
  return path === '' ? 'the top of the workspace' : path;
}

/** What a refusal at the top of the workspace needs. The top has no row, so no grant reaches it. */
const TOP_NEED = {
  write: 'The editor role, to write at the top of the workspace. A workspace admin gives it.',
  manage:
    'The admin role, to set access or a write policy at the top of the workspace. A workspace admin gives it.',
} as const;

/**
 * The caller's own explanation of a node they can see and may not change: the `access` field of a
 * 403 forbidden from assertCanWrite and assertCanManage. It is what GET access/explain answers the
 * caller about themselves (explainAccess), cut to level, reason and need, without the command: an
 * admin gives access, and the caller can only ask one. explainAccess has no manage action, so a
 * refusal to manage keeps its level and reason and names the grant it needs.
 * `null` is the top of the workspace, explained from the role alone. A key is told nothing about a
 * folder above its prefix, as readableUpTo shows it none. It writes nothing and throws nothing:
 * createSource catches a forbidden inside its transaction and goes on to commit.
 */
export async function ownAccess(
  tx: Tx,
  caller: Caller,
  nodeId: string | null,
  action: 'write' | 'manage',
): Promise<Record<string, unknown>> {
  // The caller sees the node (its level is not null), so row-level security shows its path.
  const [row] =
    nodeId === null
      ? [{ path: '' }]
      : await tx.select({ path: nodes.path }).from(nodes).where(eq(nodes.id, nodeId));
  // ensureFolder checks the deepest folder that exists, which can sit above a key's prefix, and
  // the top is above every prefix.
  if (!row || !insidePrefix(caller, row.path)) return {};
  const { path } = row;

  if (nodeId === null) {
    // node_access(null) is the caller's level at the root, by role alone (accessLevel's query).
    const [top] = await tx.execute<{ level: string | null }>(
      sql`select node_access(null::uuid) as level`,
    );
    const level = top?.level ?? 'none';
    const reason = level === 'none' ? 'not_member' : 'member_role';
    return { level, reason, need: { text: TOP_NEED[action], command: null } };
  }

  const principalId = caller.principalId;
  const explained = await explainAccess(tx, caller, { principalId, path, action: 'write' });
  if (!explained.found) return {}; // does not happen for a node the caller sees
  const { level, reason } = explained;
  const text =
    action === 'write'
      ? explained.need && `${explained.need.text} Ask a workspace admin.`
      : `A grant of manage on ${path} or a folder above it, or the admin role. A manager of ${path} or a workspace admin gives it.`;
  return { level, reason, need: text && { text, command: null } };
}
