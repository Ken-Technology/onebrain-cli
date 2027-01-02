import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { nameAddress } from '../messages/name-address.ts';
import { requireMessagesIn } from '../messages/settings.ts';
import {
  dropWebhook,
  putWebhook,
  showWebhook,
  type Webhook,
  type WebhookInput,
} from '../messages/webhook.ts';
import type { Ctx, GithubAccount, Member } from '../types.ts';
import { memberRows } from './member-rows.ts';
import { mapPgError } from './pg-errors.ts';
import { requireAdmin, requirePerson } from './roles.ts';
import { emailOfGithub, linkIn } from './ways-in.ts';

/** Puts on each their GitHub account, and the ways in that wait for their yes. For an admin. */
async function addWays(tx: Tx, people: Member[]): Promise<void> {
  const rows = await tx.execute<NonNullable<Member['github']> & { member: string }>(sql`
    select principal_id as member, github_id as id, login, asked from member_github_accounts()`);
  const accounts = new Map(rows.map(({ member, ...account }) => [member, account]));
  for (const person of people) {
    const github = accounts.get(person.principalId);
    if (github) person.github = github;
  }
  const waiting = await tx.execute<NonNullable<Member['waits']>[number] & { member: string }>(sql`
    select principal_id as member, way, value, login from member_ways_asked() order by way`);
  for (const { member, ...one } of waiting) {
    const person = people.find(({ principalId }) => principalId === member);
    if (person) person.waits = [...(person.waits ?? []), one];
  }
}

/**
 * GET members. People only. With activity, an admin also gets lastActiveAt: it comes from the
 * audit log, which only an admin reads (listAudit). For anyone else it stays null. With groups,
 * each member comes with the groups they are in, by name. With github, an admin also gets the GitHub
 * account of each who has one.
 */
export async function listMembers(
  ctx: Ctx,
  caller: Caller,
  input: { activity?: boolean; groups?: boolean; github?: boolean } = {},
): Promise<{ data: Member[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  const activity = input.activity === true && caller.role === 'admin';
  return withPrincipal(ctx.db, caller, async (tx) => {
    const data = await memberRows(tx, caller.workspaceId, sql`true`, activity);
    if (input.groups) {
      const rows = await tx.execute<{ member: string; id: string; name: string }>(sql`
        select gm.principal_id as member, g.id, g.name
          from group_members gm join groups g on g.id = gm.group_id
         where gm.workspace_id = ${caller.workspaceId}
         order by g.name`);
      // One pass over the memberships, in the order they came. A filter of all of them for each
      // member is people times memberships: seconds of the API's thread at 5,000 people (DEV-35560).
      const groupsOf = new Map<string, { id: string; name: string }[]>();
      for (const { member, id, name } of rows) {
        const groups = groupsOf.get(member);
        if (groups) groups.push({ id, name });
        else groupsOf.set(member, [{ id, name }]);
      }
      for (const member of data) member.groups = groupsOf.get(member.principalId) ?? [];
    }
    if (input.github && caller.role === 'admin') await addWays(tx, data);
    await recordAudit(tx, caller, {
      action: 'member.list',
      resourceKind: 'member',
      detail: { count: data.length },
    });
    return { data };
  });
}

/**
 * POST members: adds a person to the workspace by email. Admins only. The admin page adds one by their
 * GitHub account too (ways-in.ts), with an email or without.
 */
export async function addMember(
  ctx: Ctx,
  caller: Caller,
  input: { role: Member['role']; displayName?: string } & (
    | { email: string; github?: GithubAccount }
    | { email?: undefined; github: GithubAccount }
  ),
): Promise<Member> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  const { github } = input;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const email = input.email ?? (await emailOfGithub(tx, input.github));
    const rows = await tx
      .execute<{ id: string }>(
        sql`select invite_member(${email}, ${input.role}, ${input.displayName ?? null}) as id`,
      )
      .catch((error) => mapPgError(error, { '23505': 'That person is already a member' }));
    const id = rows[0]?.id as string;
    const waits = github && (await linkIn(tx, ctx, caller, { principalId: id, email }, github));
    const [member] = await memberRows(tx, caller.workspaceId, sql`m.principal_id = ${id}`);
    if (member && github && waits) {
      member.waits = [{ way: 'github', value: github.id, login: github.login }];
    }
    await recordAudit(tx, caller, {
      action: 'member.add',
      resourceKind: 'member',
      resourceId: id,
      detail: {
        role: input.role,
        ...(github ? { github: github.id } : {}),
        ...(waits ? { waits } : {}),
      },
    });
    return member as Member;
  });
}

/**
 * Takes the person out of every access rule that names them (access_rules_forget,
 * packages/db/sql/372-access-rules.sql) and answers which, for the audit event. Called once their
 * membership row is locked, as removeMember and leaveWorkspace must take the two locks in one order.
 */
async function leaveRules(tx: Tx, principalId: string): Promise<{ accessRules?: string[] }> {
  const [row] = await tx.execute<{ rules: string[] }>(
    sql`select access_rules_forget(${principalId}::uuid) as rules`,
  );
  return row?.rules.length ? { accessRules: row.rules } : {};
}

/**
 * DELETE members/{principalId}, with the person's group memberships, grants and reviewer entries in
 * this workspace, their place in its access rules, and every live key of the agents they own here.
 * Admins only. The last admin stays.
 */
export async function removeMember(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string },
): Promise<void> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  const workspaceId = caller.workspaceId;
  const id = input.principalId;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [target] = await tx.execute<{ role: Member['role'] }>(sql`
      select role from workspace_members where workspace_id = ${workspaceId} and principal_id = ${id}
         for update`);
    if (!target) {
      throw new DomainError('not_found', 'No such member');
    }
    if (target.role === 'admin') {
      // Locked, so two admins removing each other at once cannot leave the workspace without one.
      const admins = await tx.execute(sql`
        select principal_id from workspace_members
         where workspace_id = ${workspaceId} and role = 'admin' for update`);
      if (admins.length <= 1) {
        throw new DomainError('invalid_request', 'A workspace needs at least one admin');
      }
    }
    // Their groups, grants and reviewer entries, on deleted folders too (sql/101-members.sql).
    await tx.execute(sql`select forget_member_access(${id}::uuid)`);
    const rules = await leaveRules(tx, id);
    // Their agents' keys end with them: otherwise re-adding the person would bring every old key,
    // a leaked one too, back to life.
    const revoked = await tx.execute(sql`
      update agent_keys set revoked_at = now()
       where workspace_id = ${workspaceId} and revoked_at is null
         and agent_principal_id in (
           select id from principals
            where kind = 'agent' and workspace_id = ${workspaceId} and owner_principal_id = ${id})
      returning id`);
    await tx.execute(sql`
      delete from workspace_members where workspace_id = ${workspaceId} and principal_id = ${id}`);
    await recordAudit(tx, caller, {
      action: 'member.remove',
      resourceKind: 'member',
      resourceId: id,
      detail: { revokedKeys: revoked.length, ...rules },
    });
  });
}

/**
 * PATCH members/{principalId}: changes a member's role. Admins only, never an agent. The last
 * admin keeps the role (409), so the workspace always has one.
 */
export async function updateMember(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string; role: Member['role'] },
): Promise<Member> {
  requireAdmin(caller); // refuses an agent key and a member who is not an admin, before any query
  requireScope(caller, 'write');
  const workspaceId = caller.workspaceId;
  const id = input.principalId;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [target] = await tx.execute<{ role: Member['role'] }>(sql`
      select role from workspace_members where workspace_id = ${workspaceId} and principal_id = ${id}`);
    if (!target) {
      throw new DomainError('not_found', 'No such member');
    }
    if (target.role === 'admin' && input.role !== 'admin') {
      await requireAnotherAdmin(tx, workspaceId);
    }
    // A removal that held the row commits first: this update then finds no row, and the change
    // answers as one for a person who is no member, with no audit event.
    const updated = await tx.execute(sql`
      update workspace_members set role = ${input.role}
       where workspace_id = ${workspaceId} and principal_id = ${id}
      returning principal_id`);
    if (updated.length === 0) {
      throw new DomainError('not_found', 'No such member');
    }
    const [member] = await memberRows(tx, workspaceId, sql`m.principal_id = ${id}`);
    await recordAudit(tx, caller, {
      action: 'member.role',
      resourceKind: 'member',
      resourceId: id,
      detail: { from: target.role, to: input.role },
    });
    return member as Member;
  });
}

/**
 * PUT and DELETE members/{principalId}/address: gives a member their fixed address for agent
 * messages, another one, or with null none (DEV-34828). It is the address of the clients that are
 * signed in as them and have no hooks, such as an OAuth sign-in at /mcp where an issuer signs people
 * in: those send from it and take what waits there. One for a person; an agent of theirs has its own
 * (setAgentAddress). The member themselves or an admin, never an agent. Not found while messages are
 * off. The rule for a name, and the session behind it: packages/db/sql/434-agent-addresses.sql.
 */
export async function setMemberAddress(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string; address: string | null },
): Promise<Member> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const id = input.principalId;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    const [member] = await memberRows(tx, caller.workspaceId, sql`m.principal_id = ${id}`);
    if (!member) throw new DomainError('not_found', 'No such member');
    if (id !== caller.principalId && caller.role !== 'admin') {
      throw new DomainError('forbidden', 'Only the member themselves or a workspace admin');
    }
    await nameAddress(tx, caller, { kind: 'member', id }, input.address);
    const { address: _, ...rest } = member;
    return input.address === null ? rest : { ...rest, address: input.address };
  });
}

/**
 * The member themselves or an admin, as for their fixed address (setMemberAddress). What each may do
 * to the webhook, set it or only switch it off, is agent_webhook_right's word (messages/webhook.ts).
 */
const mayName = (caller: Caller, id: string) => async (tx: Tx) => {
  const [member] = await memberRows(tx, caller.workspaceId, sql`m.principal_id = ${id}`);
  if (!member) throw new DomainError('not_found', 'No such member');
  if (id !== caller.principalId && caller.role !== 'admin') {
    throw new DomainError('forbidden', 'Only the member themselves or a workspace admin');
  }
};

/**
 * PUT members/{principalId}/webhook: sets the wake webhook of a member's fixed address (DEV-34829),
 * as setAgentWebhook does for an agent's: for a person whose client has no hooks and runs when it is
 * called. Only the member themselves sets it; an admin who is not that member only switches it off.
 * Never an agent. 409 for a member without a fixed address. Not found while messages are off.
 */
export async function setMemberWebhook(
  ctx: Ctx,
  caller: Caller,
  input: WebhookInput & { principalId: string },
): Promise<Webhook> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const { principalId: id, ...webhook } = input;
  return putWebhook(ctx, caller, { kind: 'member', id }, webhook, mayName(caller, id));
}

/**
 * GET members/{principalId}/webhook: it with its last calls. Where it calls only for the member
 * themselves; an admin who is not that member reads the rest. Never the key.
 */
export async function getMemberWebhook(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string },
): Promise<Webhook> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const id = input.principalId;
  return showWebhook(ctx, caller, { kind: 'member', id }, mayName(caller, id));
}

/** DELETE members/{principalId}/webhook: takes it away, with its key. The member or an admin. */
export async function removeMemberWebhook(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string },
): Promise<void> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const id = input.principalId;
  return dropWebhook(ctx, caller, { kind: 'member', id }, mayName(caller, id));
}

/**
 * Throws conflict unless the workspace has an admin besides the one about to stop being one. The
 * admins' rows stay locked, so two changes at once cannot both pass.
 */
async function requireAnotherAdmin(tx: Tx, workspaceId: string): Promise<void> {
  const admins = await tx.execute(sql`
    select principal_id from workspace_members
     where workspace_id = ${workspaceId} and role = 'admin' for update`);
  if (admins.length <= 1) {
    throw new DomainError('conflict', 'A workspace needs at least one admin');
  }
}

/**
 * POST leave: the caller leaves the workspace, and with them what removeMember takes: their group
 * memberships, their grants here, their place in the access rules and every live key of the agents
 * they own here. Any member, never an agent. The last admin stays (409). Definer functions do it
 * (leave_workspace(), sql/101-members.sql), because only an admin may write those rows through the
 * policies.
 */
export async function leaveWorkspace(ctx: Ctx, caller: Caller): Promise<void> {
  requirePerson(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [left] = await tx.execute<{ outcome: string; revokedKeys: number }>(
      sql`select outcome, revoked_keys as "revokedKeys" from leave_workspace()`,
    );
    if (left?.outcome === 'last_admin') {
      throw new DomainError('conflict', 'A workspace needs at least one admin');
    }
    if (left?.outcome !== 'left') {
      throw new DomainError('not_found', 'No such member');
    }
    const rules = await leaveRules(tx, caller.principalId);
    await recordAudit(tx, caller, {
      action: 'member.leave',
      resourceKind: 'member',
      resourceId: caller.principalId,
      detail: { revokedKeys: left.revokedKeys, ...rules },
    });
  });
}
