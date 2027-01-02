import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { lockRules } from '../access-rules/lock.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, Group, Member } from '../types.ts';
import { memberRows } from './member-rows.ts';
import { mapPgError } from './pg-errors.ts';
import { requireAdmin, requirePerson } from './roles.ts';

/** Throws not_found unless the group is in the caller's workspace. */
async function requireGroup(tx: Tx, workspaceId: string, id: string): Promise<void> {
  const rows = await tx.execute(
    sql`select 1 from groups where workspace_id = ${workspaceId} and id = ${id}`,
  );
  if (rows.length === 0) {
    throw new DomainError('not_found', 'No such group');
  }
}

/** GET groups. People only. */
export async function listGroups(ctx: Ctx, caller: Caller): Promise<{ data: Group[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const data = [
      ...(await tx.execute<Group>(sql`
        select g.id, g.name, count(gm.principal_id)::int as "memberCount"
          from groups g left join group_members gm on gm.group_id = g.id
         where g.workspace_id = ${caller.workspaceId}
         group by g.id
         order by g.name`)),
    ];
    await recordAudit(tx, caller, {
      action: 'group.list',
      resourceKind: 'group',
      detail: { count: data.length },
    });
    return { data };
  });
}

/** POST groups. Admins only. Names are unique in the workspace. */
export async function createGroup(
  ctx: Ctx,
  caller: Caller,
  input: { name: string },
): Promise<Group> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [group] = await tx
      .execute<{ id: string }>(sql`
        insert into groups (workspace_id, name) values (${caller.workspaceId}, ${input.name})
        returning id`)
      .catch((error) => mapPgError(error, { '23505': 'A group with that name already exists' }));
    const id = group?.id as string;
    await recordAudit(tx, caller, {
      action: 'group.create',
      resourceKind: 'group',
      resourceId: id,
    });
    return { id, name: input.name, memberCount: 0 };
  });
}

/**
 * DELETE groups/{id} with its grants and rule memberships. Admins only. A rule that then admits nobody stays
 * and hides (access_rules_forget). Removed rules keep the id for history.
 */
export async function deleteGroup(ctx: Ctx, caller: Caller, input: { id: string }): Promise<void> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireGroup(tx, caller.workspaceId, input.id);
    // The lock of every write of a rule: one being written with this group in it is found here, or
    // waits and then finds no group.
    await lockRules(tx, caller.workspaceId);
    const rules = await tx.execute<{ id: string }>(sql`
      update access_rules set group_ids = array_remove(group_ids, ${input.id}::uuid)
       where workspace_id = ${caller.workspaceId} and state <> 'removed'
         and ${input.id}::uuid = any (group_ids)
      returning id`);
    // grants.grantee_id has no foreign key, so the workspace filter is ours.
    await tx.execute(sql`
      delete from grants
       where workspace_id = ${caller.workspaceId} and grantee_kind = 'group' and grantee_id = ${input.id}`);
    await tx.execute(
      sql`delete from groups where workspace_id = ${caller.workspaceId} and id = ${input.id}`,
    );
    await recordAudit(tx, caller, {
      action: 'group.delete',
      resourceKind: 'group',
      resourceId: input.id,
      ...(rules.length > 0 ? { detail: { accessRules: rules.map((rule) => rule.id).sort() } } : {}),
    });
  });
}

/**
 * Access rules that admit the group (not removed): those that admit nobody without it and those that still
 * admit others. Only current team members count, as in readable_access_keys. Admins only: rules say something
 * is hidden.
 */
export async function groupRules(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<{ nobody: number; others: number }> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireGroup(tx, caller.workspaceId, input.id);
    const rules = await tx.execute<{ others: boolean }>(sql`
      select exists (
               select 1 from workspace_members m
                where m.workspace_id = r.workspace_id
                  and (m.principal_id = any (r.principal_ids)
                       or exists (select 1 from group_members g
                                   where g.workspace_id = m.workspace_id
                                     and g.principal_id = m.principal_id
                                     and g.group_id = any (r.group_ids)
                                     and g.group_id <> ${input.id}))) as others
        from access_rules r
       where r.workspace_id = ${caller.workspaceId} and r.state <> 'removed'
         and ${input.id}::uuid = any (r.group_ids)`);
    const others = rules.filter((rule) => rule.others).length;
    await recordAudit(tx, caller, {
      action: 'group.rule.list',
      resourceKind: 'group',
      resourceId: input.id,
      detail: { count: rules.length },
    });
    return { nobody: rules.length - others, others };
  });
}

/** GET groups/{id}/members. People only. */
export async function listGroupMembers(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<{ data: Member[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireGroup(tx, caller.workspaceId, input.id);
    const data = await memberRows(
      tx,
      caller.workspaceId,
      sql`m.principal_id in (select principal_id from group_members where group_id = ${input.id})`,
    );
    await recordAudit(tx, caller, {
      action: 'group.member.list',
      resourceKind: 'group',
      resourceId: input.id,
      detail: { count: data.length },
    });
    return { data };
  });
}

/** POST groups/{id}/members: adds a workspace member to the group by email. Admins only. */
export async function addGroupMember(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; email: string },
): Promise<Member> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireGroup(tx, caller.workspaceId, input.id);
    const email = input.email.trim().toLowerCase();
    // Locked for share, so a removal or a leave of this person waits for this write, or this read
    // finds them gone (identity/members.ts).
    await tx.execute(sql`
      select 1 from workspace_members m join principals p on p.id = m.principal_id
       where m.workspace_id = ${caller.workspaceId} and p.email = ${email} for share of m`);
    const [member] = await memberRows(tx, caller.workspaceId, sql`p.email = ${email}`);
    if (!member) {
      throw new DomainError('invalid_request', 'Only a member of the workspace can join a group');
    }
    await tx
      .execute(sql`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${caller.workspaceId}, ${input.id}, ${member.principalId})`)
      .catch((error) => mapPgError(error, { '23505': 'That member is already in the group' }));
    await recordAudit(tx, caller, {
      action: 'group.member.add',
      resourceKind: 'group',
      resourceId: input.id,
      detail: { principalId: member.principalId },
    });
    return member;
  });
}

/** DELETE groups/{id}/members/{principalId}. Admins only. */
export async function removeGroupMember(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; principalId: string },
): Promise<void> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const removed = await tx.execute(sql`
      delete from group_members
       where workspace_id = ${caller.workspaceId} and group_id = ${input.id}
         and principal_id = ${input.principalId}
      returning id`);
    if (removed.length === 0) {
      throw new DomainError('not_found', 'No such group member');
    }
    await recordAudit(tx, caller, {
      action: 'group.member.remove',
      resourceKind: 'group',
      resourceId: input.id,
      detail: { principalId: input.principalId },
    });
  });
}

/** PATCH groups/{id}: rename. Admins only. Names unique; grants and members refer by id. */
export async function updateGroup(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; name: string },
): Promise<Group> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireGroup(tx, caller.workspaceId, input.id);
    await tx
      .execute(sql`
        update groups set name = ${input.name}
         where workspace_id = ${caller.workspaceId} and id = ${input.id}`)
      .catch((error) => mapPgError(error, { '23505': 'A group with that name already exists' }));
    const [group] = await tx.execute<Group>(sql`
      select g.id, g.name, count(gm.principal_id)::int as "memberCount"
        from groups g left join group_members gm on gm.group_id = g.id
       where g.workspace_id = ${caller.workspaceId} and g.id = ${input.id}
       group by g.id`);
    await recordAudit(tx, caller, {
      action: 'group.rename',
      resourceKind: 'group',
      resourceId: input.id,
    });
    return group as Group;
  });
}
