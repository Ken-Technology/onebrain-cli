import { type Caller, nodes, withPrincipal } from '@onebrain/db';
import { eq } from 'drizzle-orm';
import { assertCanManage, assertCanWrite } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import type { Ctx, Node, NodeRow } from '../types.ts';
import {
  assertPrivateAllowed,
  ensureFolder,
  findNode,
  isPrivatePath,
  normalizePath,
  toNodes,
} from './nodes.ts';

const missing = () => new DomainError('not_found', 'No such folder');
const exists = (path: string) => new DomainError('conflict', `${path} already exists`);
const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));

/**
 * POST folders. The path decides visibility: under me/ private to the caller's actsAs with no rights needed,
 * else shared, needing edit on the nearest existing folder, or manage there for a non-default access or write
 * policy (a person only). 409 when the caller sees a node there, 404 when a hidden one holds it.
 */
export async function createFolder(
  ctx: Ctx,
  caller: Caller,
  input: {
    path: string;
    access?: 'open' | 'restricted';
    writePolicy?: 'review' | 'direct' | 'inherit';
    visibility?: 'workspace' | 'private';
  },
): Promise<Node> {
  requireScope(caller, 'write');
  const path = normalizePath(input.path);
  if (path === '') {
    throw new DomainError('invalid_request', 'A folder needs a path');
  }
  const isPrivate = isPrivatePath(path);
  if (input.visibility === 'private' && !isPrivate) {
    throw new DomainError('invalid_request', 'Private files live under me/');
  }
  if (input.visibility === 'workspace' && isPrivate) {
    throw new DomainError('invalid_request', 'Everything under me/ is private');
  }
  assertPrivateAllowed(caller, path);
  requirePath(caller, path);
  const access = input.access ?? 'open';
  const writePolicy = input.writePolicy ?? 'inherit';
  const visibility = isPrivate ? 'private' : 'workspace';
  const custom = access !== 'open' || writePolicy !== 'inherit';
  if (custom) {
    // Access and review are the rules an agent works under: only a person sets them.
    requirePerson(caller);
  }

  return withPrincipal(ctx.db, caller, async (tx) => {
    if (await findNode(tx, caller, path)) {
      throw exists(path);
    }
    if (!isPrivate) {
      let nearest: NodeRow | null = null;
      for (let at = parentOf(path); at !== '' && !nearest; at = parentOf(at)) {
        nearest = await findNode(tx, caller, at);
      }
      await (custom ? assertCanManage : assertCanWrite)(tx, caller, nearest?.id ?? null);
    }
    const parentPath = parentOf(path);
    const parent = parentPath === '' ? null : await ensureFolder(tx, caller, parentPath);
    // One statement with every flag set, so nodes_guard_flags never runs. Not insertNode: it hands
    // back a node that already holds the path, and here that is an error.
    const inserted: NodeRow[] = await tx
      .insert(nodes)
      .values({
        workspaceId: caller.workspaceId,
        parentId: parent?.id ?? null,
        kind: 'folder',
        name: path.slice(path.lastIndexOf('/') + 1),
        path,
        ancestors: parent ? [...parent.ancestors, parent.id] : [],
        ownerPrincipalId: caller.actsAs,
        visibility,
        access,
        writePolicy,
      })
      .onConflictDoNothing()
      .returning();
    const row = inserted[0];
    if (!row) {
      // Someone else holds the path: a concurrent create the caller sees, or a hidden node.
      throw (await findNode(tx, caller, path)) ? exists(path) : missing();
    }
    const [shaped] = await toNodes(tx, [row]);
    if (!shaped) {
      throw missing();
    }
    await recordAudit(tx, caller, {
      action: 'folder.create',
      resourceKind: 'folder',
      resourceId: row.id,
      detail: { access, writePolicy, visibility },
    });
    return shaped;
  });
}

/** PATCH folders: access and write policy. A person with manage on the folder; never an agent. */
export async function updateFolder(
  ctx: Ctx,
  caller: Caller,
  input: {
    path: string;
    access?: 'open' | 'restricted';
    writePolicy?: 'review' | 'direct' | 'inherit';
  },
): Promise<Node> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const path = normalizePath(input.path);
  requirePath(caller, path);
  const changes = {
    ...(input.access === undefined ? {} : { access: input.access }),
    ...(input.writePolicy === undefined ? {} : { writePolicy: input.writePolicy }),
  };

  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    if (!node) {
      throw missing();
    }
    if (node.kind === 'file') {
      throw new DomainError('invalid_request', 'Only folders have these settings');
    }
    await assertCanManage(tx, caller, node.id);
    const updated: NodeRow[] = await tx
      .update(nodes)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(nodes.id, node.id))
      .returning();
    const row = updated[0] as NodeRow;
    const [shaped] = await toNodes(tx, [row]);
    if (!shaped) {
      throw missing();
    }
    await recordAudit(tx, caller, {
      action: 'folder.update',
      resourceKind: 'folder',
      resourceId: row.id,
      detail: { changed: Object.keys(changes) },
    });
    return shaped;
  });
}
