import { type Caller, grants, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanManage } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { findNode, isPrivatePath, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Grant, NodeRow, Ref } from '../types.ts';

// granteeKind is the column: a principal or a group. kind is what the grantee is.
type Grantee = Required<Grant['grantee']> & { granteeKind: Grant['granteeKind'] };
type Target = { path?: string; principal?: string; group?: string };
type GrantRow = {
  id: string;
  path: string;
  granteeKind: Grant['granteeKind'];
  granteeId: string;
  role: Grant['role'];
  createdAt: Date | string;
  name: string | null; // null: the grantee is gone
  displayName: string | null;
  kind: Grantee['kind'] | null;
  addedById: string | null;
  addedByName: string | null; // null with an id: someone the caller's transaction cannot see
};

/**
 * The select every read here starts with, to be followed by a where. grantee_id has no foreign key, so every
 * join names the workspace. A function, so nothing runs at module load.
 */
function grantRows() {
  return sql`
    select g.id, n.path, g.grantee_kind as "granteeKind", g.grantee_id as "granteeId", g.role,
           g.created_at as "createdAt",
           coalesce(gr.name, case p.kind when 'user' then p.email else p.display_name end) as name,
           coalesce(gr.name, p.display_name) as "displayName",
           case when gr.id is not null then 'group' else p.kind end as kind,
           g.created_by as "addedById", adder.display_name as "addedByName"
      from grants g
      join nodes n on n.workspace_id = g.workspace_id and n.id = g.node_id
      left join groups gr on g.grantee_kind = 'group' and gr.workspace_id = g.workspace_id and gr.id = g.grantee_id
      left join principals p on g.grantee_kind = 'principal' and p.id = g.grantee_id and p.deleted_at is null
        and (p.workspace_id is null or p.workspace_id = g.workspace_id)
      left join principals adder on adder.id = g.created_by`;
}

/** One row as a Grant, or nothing when the grantee is gone. `at` is the path asked about, null for a list by grantee. */
function toGrant(row: GrantRow, at: string | null): Grant[] {
  if (row.name === null || row.displayName === null || row.kind === null) return [];
  const addedBy: Ref | null = row.addedById
    ? { id: row.addedById, displayName: row.addedByName ?? 'unknown' }
    : null;
  return [
    {
      id: row.id,
      path: row.path,
      granteeKind: row.granteeKind,
      grantee: { id: row.granteeId, name: row.name, displayName: row.displayName, kind: row.kind },
      role: row.role,
      inheritedFrom: at === null || row.path === at ? null : row.path,
      createdAt: new Date(row.createdAt).toISOString(),
      addedBy,
    },
  ];
}

/**
 * Exactly one of path, principal, group. People only: grants name members by email. By path: the node's and
 * each readable ancestor's (inheritedFrom). By grantee: its grants on the nodes the caller manages; a grant
 * through a group is the group's.
 */
export async function listGrants(
  ctx: Ctx,
  caller: Caller,
  input: { path?: string; principal?: string; group?: string },
): Promise<{ data: Grant[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  const given = [input.path, input.principal, input.group].filter((value) => value !== undefined);
  if (given.length !== 1) {
    throw new DomainError('invalid_request', 'Name exactly one of path, principal and group');
  }
  if (input.path === undefined) return listGrantsOf(ctx, caller, input);
  const path = normalizePath(input.path);
  requirePath(caller, path);

  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    if (!node) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const rows = await tx.execute<GrantRow>(sql`${grantRows()}
      where g.workspace_id = ${caller.workspaceId}
        and g.node_id = any (${`{${[...node.ancestors, node.id].join(',')}}`}::uuid[])
      order by length(n.path), name`);
    const data = Array.from(rows).flatMap((row) => toGrant(row, node.path));
    await recordAudit(tx, caller, {
      action: 'grant.list',
      resourceKind: 'node',
      resourceId: node.id,
      detail: { count: data.length },
    });
    return { data };
  });
}

const GRANTEE_RESOURCE = { user: 'member', agent: 'agent', group: 'group' } as const;

/** The grants of one grantee on the nodes the caller manages, by path. */
async function listGrantsOf(ctx: Ctx, caller: Caller, input: Target): Promise<{ data: Grant[] }> {
  return withPrincipal(ctx.db, caller, async (tx) => {
    const grantee = await resolveGrantee(tx, caller, input);
    // A key limited to a prefix lists only inside it, as requirePath holds a list by path.
    const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '');
    const inside = prefix
      ? sql`and (n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`
      : sql``;
    // Row-level security already hides a grant on a node the caller cannot read, and a deleted
    // node. can_manage narrows that to the nodes whose access the caller may change.
    const rows = await tx.execute<GrantRow>(sql`${grantRows()}
      where g.workspace_id = ${caller.workspaceId}
        and g.grantee_kind = ${grantee.granteeKind} and g.grantee_id = ${grantee.id}
        and can_manage(g.node_id) ${inside}
      order by n.path collate "C"`);
    const data = Array.from(rows).flatMap((row) => toGrant(row, null));
    await recordAudit(tx, caller, {
      action: 'grant.list',
      resourceKind: GRANTEE_RESOURCE[grantee.kind],
      resourceId: grantee.id,
      detail: { count: data.length },
    });
    return { data };
  });
}

/**
 * PUT grants: principal is a member's email or an agent's name. People only, with manage on the
 * node. Replaces the role of an existing grant to the same grantee.
 */
export async function putGrant(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; principal?: string; group?: string; role: 'view' | 'edit' | 'manage' },
): Promise<Grant> {
  requirePerson(caller); // an agent never changes who may do what
  requireScope(caller, 'write');
  const path = sharedPath(caller, input);

  return withPrincipal(ctx.db, caller, async (tx) => {
    const { node, grantee } = await resolve(tx, caller, path, input);
    const [row] = await tx
      .insert(grants)
      .values({
        workspaceId: caller.workspaceId,
        nodeId: node.id,
        granteeKind: grantee.granteeKind,
        granteeId: grantee.id,
        role: input.role,
        createdBy: caller.principalId,
      })
      .onConflictDoUpdate({
        target: [grants.nodeId, grants.granteeKind, grants.granteeId],
        // The role and nothing else: refuse_grant_move (30-access.sql) refuses any other change,
        // so a grant keeps who made it and when.
        set: { role: input.role },
      })
      .returning({ id: grants.id });
    const id = row?.id as string;
    const [stored] = await tx.execute<GrantRow>(sql`${grantRows()} where g.id = ${id}`);
    const [grant] = toGrant(stored as GrantRow, node.path);
    await recordAudit(tx, caller, {
      action: 'grant.put',
      resourceKind: 'grant',
      resourceId: id,
      detail: {
        nodeId: node.id,
        granteeKind: grantee.granteeKind,
        granteeId: grantee.id,
        role: input.role,
      },
    });
    return grant as Grant;
  });
}

/** DELETE grants?path=&principal=&group=. People only, with manage on the node. */
export async function deleteGrant(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; principal?: string; group?: string },
): Promise<void> {
  requirePerson(caller);
  requireScope(caller, 'write');
  const path = sharedPath(caller, input);

  await withPrincipal(ctx.db, caller, async (tx) => {
    const { node, grantee } = await resolve(tx, caller, path, input);
    const [row] = await tx
      .delete(grants)
      .where(
        and(
          eq(grants.workspaceId, caller.workspaceId),
          eq(grants.nodeId, node.id),
          eq(grants.granteeKind, grantee.granteeKind),
          eq(grants.granteeId, grantee.id),
        ),
      )
      .returning({ id: grants.id });
    if (!row) {
      throw new DomainError('not_found', 'No such grant');
    }
    await recordAudit(tx, caller, {
      action: 'grant.delete',
      resourceKind: 'grant',
      resourceId: row.id,
      detail: { nodeId: node.id, granteeKind: grantee.granteeKind, granteeId: grantee.id },
    });
  });
}

/** The normalized path of a grant change. Everything under me/ is its owner's alone. */
function sharedPath(caller: Caller, input: Target & { path: string }): string {
  if ((input.principal === undefined) === (input.group === undefined)) {
    throw new DomainError('invalid_request', 'Name exactly one of principal and group');
  }
  const path = normalizePath(input.path);
  if (isPrivatePath(path)) {
    throw new DomainError('invalid_request', 'A private item cannot be shared');
  }
  requirePath(caller, path);
  return path;
}

/** The node the caller manages at the path, and the grantee the input names. */
async function resolve(
  tx: Tx,
  caller: Caller,
  path: string,
  input: Target & { path: string },
): Promise<{ node: NodeRow; grantee: Grantee }> {
  const node = await findNode(tx, caller, path);
  if (!node) {
    throw await pathNotFound(tx, caller, path, 'Not found');
  }
  await assertCanManage(tx, caller, node.id);
  return { node, grantee: await resolveGrantee(tx, caller, input) };
}

/** A group by name, a member by email, or a workspace-owned agent by name. */
async function resolveGrantee(tx: Tx, caller: Caller, input: Target): Promise<Grantee> {
  const ws = caller.workspaceId;
  if (input.group !== undefined) {
    const [group] = await tx.execute<{ id: string; name: string }>(sql`
      select id, name from groups where workspace_id = ${ws} and name = ${input.group}`);
    if (!group) {
      throw new DomainError('invalid_request', `No group named ${input.group}`);
    }
    return { granteeKind: 'group', kind: 'group', ...group, displayName: group.name };
  }
  const name = input.principal as string;
  if (name.includes('@')) {
    // Locked for share, so a removal or a leave of this person waits for this write, or this read
    // finds them gone (identity/members.ts).
    const [person] = await tx.execute<{ id: string; name: string; displayName: string }>(sql`
      select p.id, p.email as name, p.display_name as "displayName" from principals p
      join workspace_members m on m.workspace_id = ${ws} and m.principal_id = p.id
      where p.email = ${name.toLowerCase()} and p.deleted_at is null for share of m`);
    if (!person) {
      throw new DomainError('invalid_request', `${name} is not a member of this workspace`);
    }
    return { granteeKind: 'principal', kind: 'user', ...person };
  }
  const [agent] = await tx.execute<{ id: string; owner_kind: string }>(sql`
    select id, owner_kind from principals
    where kind = 'agent' and workspace_id = ${ws} and display_name = ${name} and deleted_at is null`);
  if (!agent) {
    throw new DomainError('invalid_request', `No agent named ${name}`);
  }
  if (agent.owner_kind === 'user') {
    throw new DomainError(
      'agent_is_owned',
      `${name} works for a person and has that person's access; grant to the person instead`,
    );
  }
  return { granteeKind: 'principal', kind: 'agent', id: agent.id, name, displayName: name };
}
