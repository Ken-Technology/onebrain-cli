import { type Caller, folderReviewers, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { isUuid } from '../ids.ts';
import { findNode, isPrivatePath, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Reviewer } from '../types.ts';
import { idNotFound, pathNotFound } from './hints.ts';
import { assertCanManage } from './index.ts';
import { reviewerRows } from './write-policy.ts';

type Who = { principalId: string } | { groupId: string };

/**
 * The entries that apply to a node, as Reviewers, oldest first, and the folder they sit on. Null
 * when nothing at or above the node has any. canWrite asks writers_of (95-writers-of.sql) about
 * that folder, once: a person who can write it, or a group one member of which can.
 */
async function entriesFor(
  tx: Tx,
  nodeId: string,
): Promise<{ folderId: string; folderPath: string; entries: Reviewer[] } | null> {
  const rows = await reviewerRows(tx, [nodeId]);
  const [first] = rows;
  if (!first) return null;
  const writers = new Set(
    (
      await tx.execute<{ id: string }>(
        sql`select w.id from unnest(writers_of(${first.folder_id}::uuid)) as w(id)`,
      )
    ).map((row) => row.id),
  );
  const byEntry = new Map<string, Reviewer & { at: number }>();
  for (const row of rows) {
    const canWrite = row.person_id !== null && writers.has(row.person_id);
    const known = byEntry.get(row.entry_id);
    if (known) {
      known.canWrite ||= canWrite; // a group: one member who can write is enough
      continue;
    }
    const added = new Date(row.added_at);
    byEntry.set(row.entry_id, {
      id: row.entry_id,
      principal: row.principal_id
        ? { id: row.principal_id, displayName: row.person_name ?? 'unknown' }
        : null,
      group: row.group_id ? { id: row.group_id, displayName: row.group_name ?? 'unknown' } : null,
      canWrite,
      addedAt: added.toISOString(),
      at: added.getTime(),
    });
  }
  const entries = [...byEntry.values()]
    .sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
    .map(({ at: _at, ...entry }) => entry);
  return { folderId: first.folder_id, folderPath: first.folder_path, entries };
}

/**
 * GET reviewers?path=: who reviews a folder, a skill or a file, for anyone who can read it. The
 * entries are those of the nearest folder at or above the path that has any; inheritedFrom names
 * that folder when it is not the path itself. A path the caller cannot read is a missing one. The
 * root and everything under me/ have none.
 */
export async function listReviewers(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<{ data: Reviewer[]; inheritedFrom: string | null }> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  if (path !== '') requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = path === '' ? null : await findNode(tx, caller, path);
    // A file at version 0 is a proposal to create it, not there yet (tree/meta.ts).
    if (path !== '' && (!node || (node.kind === 'file' && !node.currentVersion))) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    // The root has no row and nothing under me/ is reviewed: no reviewers, by rule.
    const found = node && !isPrivatePath(path) ? await entriesFor(tx, node.id) : null;
    const reply = found
      ? { data: found.entries, inheritedFrom: found.folderPath === path ? null : found.folderPath }
      : { data: [], inheritedFrom: null };
    await recordAudit(tx, caller, {
      action: 'reviewer.list',
      resourceKind: node?.kind ?? 'folder',
      ...(node ? { resourceId: node.id } : {}),
      detail: { count: reply.data.length },
    });
    return reply;
  });
}

/** A member by email or a group by name, as PUT grants finds them (grants/grants.ts). */
async function resolveWho(
  tx: Tx,
  caller: Caller,
  input: { principal?: string; group?: string },
): Promise<Who> {
  const ws = caller.workspaceId;
  if (input.group !== undefined) {
    const [group] = await tx.execute<{ id: string }>(
      sql`select id from groups where workspace_id = ${ws} and name = ${input.group}`,
    );
    if (!group) throw new DomainError('invalid_request', `No group named ${input.group}`);
    return { groupId: group.id };
  }
  const email = input.principal as string;
  if (!email.includes('@')) {
    throw new DomainError(
      'invalid_request',
      "A reviewer is a person or a group: give a member's email",
    );
  }
  // Locked for share, so a removal or a leave of this person waits for this write, or this read
  // finds them gone (identity/members.ts).
  const [person] = await tx.execute<{ id: string }>(sql`
    select p.id from principals p
    join workspace_members m on m.workspace_id = ${ws} and m.principal_id = p.id
    where p.email = ${email.toLowerCase()} and p.kind = 'user' and p.deleted_at is null
    for share of m`);
  if (!person) {
    throw new DomainError('invalid_request', `${email} is not a member of this workspace`);
  }
  return { principalId: person.id };
}

/**
 * PUT reviewers: a person with manage on a folder names a member or a group as its reviewer.
 * 409 cannot_write when that reviewer could not write the folder: they could accept nothing.
 * Naming the same reviewer again answers the entry that exists.
 */
export async function putReviewer(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; principal?: string; group?: string },
): Promise<Reviewer> {
  requireScope(caller, 'write');
  requirePerson(caller); // an agent never changes who may do what
  if ((input.principal === undefined) === (input.group === undefined)) {
    throw new DomainError('invalid_request', 'Name exactly one of principal and group');
  }
  const path = normalizePath(input.path);
  if (path === '') {
    throw new DomainError('invalid_request', 'The workspace root has no reviewers: name a folder');
  }
  if (isPrivatePath(path)) {
    throw new DomainError('invalid_request', 'A private folder has no reviewers');
  }
  requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    if (!node || (node.kind === 'file' && !node.currentVersion)) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    await assertCanManage(tx, caller, node.id);
    // After the manage check: a caller without it learns nothing about members and groups.
    if (node.kind === 'file') {
      throw new DomainError('invalid_request', 'Reviewers are set on a folder, not a file');
    }
    const who = await resolveWho(tx, caller, input);
    await tx
      .insert(folderReviewers)
      .values({
        workspaceId: caller.workspaceId,
        nodeId: node.id,
        principalId: 'principalId' in who ? who.principalId : null,
        groupId: 'groupId' in who ? who.groupId : null,
        createdBy: caller.principalId,
      })
      .onConflictDoNothing(); // the same reviewer twice is one entry
    const found = await entriesFor(tx, node.id);
    const entry = found?.entries.find((one) =>
      'principalId' in who ? one.principal?.id === who.principalId : one.group?.id === who.groupId,
    );
    // The entry is on this folder, so this folder is the nearest that has any. Thrown, the
    // insert above is rolled back with the transaction.
    if (!entry || found?.folderId !== node.id || !entry.canWrite) {
      throw new DomainError(
        'conflict',
        'This reviewer cannot edit this folder, so they could accept nothing here. Give them edit access first.',
        { reason: 'cannot_write' },
      );
    }
    await recordAudit(tx, caller, {
      action: 'reviewer.add',
      resourceKind: node.kind,
      resourceId: node.id,
      detail: 'principalId' in who ? { principal: who.principalId } : { group: who.groupId },
    });
    return entry;
  });
}

/** DELETE reviewers?id=: a person with manage on the folder removes one of its reviewers. */
export async function deleteReviewer(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<void> {
  requireScope(caller, 'write');
  requirePerson(caller);
  await withPrincipal(ctx.db, caller, async (tx) => {
    // Under row-level security: an entry on a folder the caller cannot read is not there.
    const [entry] = isUuid(input.id)
      ? await tx.execute<{
          node_id: string;
          principal_id: string | null;
          group_id: string | null;
          path: string;
          kind: string;
        }>(sql`
          select r.node_id, r.principal_id, r.group_id, n.path, n.kind
            from folder_reviewers r
            join nodes n on n.workspace_id = r.workspace_id and n.id = r.node_id
           where r.id = ${input.id} and r.workspace_id = ${caller.workspaceId}`)
      : [];
    if (!entry) throw idNotFound('No such reviewer');
    requirePath(caller, entry.path);
    await assertCanManage(tx, caller, entry.node_id);
    await tx
      .delete(folderReviewers)
      .where(
        and(eq(folderReviewers.id, input.id), eq(folderReviewers.workspaceId, caller.workspaceId)),
      );
    await recordAudit(tx, caller, {
      action: 'reviewer.remove',
      resourceKind: entry.kind,
      resourceId: entry.node_id,
      detail: entry.principal_id ? { principal: entry.principal_id } : { group: entry.group_id },
    });
  });
}
