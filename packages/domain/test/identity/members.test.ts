import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addGroupMember, listGroupMembers } from '../../src/identity/groups.ts';
import {
  addMember,
  leaveWorkspace,
  listMembers,
  updateMember,
} from '../../src/identity/members.ts';
import type { Ctx } from '../../src/index.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<
  'org' | 'ws' | 'other' | 'root' | 'ed' | 'vi' | 'out' | 'edClaude' | 'team' | 'ops',
  string
>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
async function count(query: SQL): Promise<number> {
  return Number(((await seed.execute<{ n: number }>(query))[0] as { n: number }).n);
}
/** A person of the workspace kenso. */
const person = (principalId: string, email: string, role: 'admin' | 'editor' | 'viewer'): Caller =>
  testCaller({
    principalId,
    email,
    displayName: email,
    role,
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
  });
const admin = () => person(id.root, 'root@test', 'admin');
/** ed-claude, an agent ed owns, with a key. */
const agent = () =>
  testCaller({
    principalId: id.edClaude,
    kind: 'agent',
    email: null,
    role: 'editor',
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
    ownerPrincipalId: id.ed,
  });

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app') } as unknown as Ctx; // onebrain_app
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.ws = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso')
    returning id`);
  id.other = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Other', 'other')
    returning id`);
  // root: the organization's owner and kenso's one admin, signed in, with a title and a time zone.
  id.root = await one(sql`
    insert into principals (kind, email, display_name, subject, title, timezone, current_workspace_id)
    values ('user', 'root@test', 'Root', 'sub-root', 'Founder', 'Europe/Bucharest', ${id.ws})
    returning id`);
  // ed: an editor who has signed in. vi: a viewer who has not. out: in the other workspace only.
  id.ed = await one(sql`
    insert into principals (kind, email, display_name, subject, current_workspace_id)
    values ('user', 'ed@test', 'Ed', 'sub-ed', ${id.ws}) returning id`);
  id.vi = await one(sql`
    insert into principals (kind, email, display_name) values ('user', 'vi@test', 'Vi') returning id`);
  id.out = await one(sql`
    insert into principals (kind, email, display_name, subject)
    values ('user', 'out@test', 'Out', 'sub-out') returning id`);
  await seed.execute(sql`
    insert into organization_members (organization_id, principal_id, role)
    values (${id.org}, ${id.root}, 'owner')`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.ws}, ${id.root}, 'admin'), (${id.ws}, ${id.ed}, 'editor'),
           (${id.ws}, ${id.vi}, 'viewer'), (${id.other}, ${id.out}, 'editor')`);
  id.edClaude = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${id.ws}, 'user', ${id.ed}) returning id`);
  await seed.execute(sql`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
    values (${id.ws}, ${id.edClaude}, 'edClaudeKey1', 'not-a-hash', '{read}'::text[])`);
  id.team = await one(
    sql`insert into groups (workspace_id, name) values (${id.ws}, 'team') returning id`,
  );
  await seed.execute(sql`
    insert into group_members (workspace_id, group_id, principal_id)
    values (${id.ws}, ${id.team}, ${id.ed}), (${id.ws}, ${id.team}, ${id.vi})`);
  id.ops = await one(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${id.ws}, 'folder', 'ops', 'ops', ${id.root}, 'restricted', 'inherit') returning id`);
  await seed.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${id.ws}, ${id.ops}, 'principal', ${id.ed}, 'view')`);
  // What lastActiveAt reads: an event of root's, and one of ed-claude's acting for ed. One
  // statement each: the chain trigger numbers each row after the one before.
  await seed.execute(sql`
    insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id, occurred_at)
    values (${id.ws}, ${id.root}, 'tree.list', 'node', 'seed-1', '2026-11-01T10:00:00Z')`);
  await seed.execute(sql`
    insert into audit_events
      (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, request_id, occurred_at)
    values (${id.ws}, ${id.edClaude}, ${id.ed}, 'memory.create', 'memory', 'seed-2', '2026-11-02T09:00:00Z')`);
});
afterAll(() => database?.drop()); // closes every pool

describe('the fields of a member', () => {
  it('lists every member with joined, orgRole, title and timezone, and lastActiveAt null', async () => {
    const { data } = await listMembers(ctx, admin(), {});
    expect(data).toEqual([
      {
        principalId: id.ed,
        email: 'ed@test',
        displayName: 'Ed',
        role: 'editor',
        joined: true,
        orgRole: null,
        title: null,
        timezone: null,
        lastActiveAt: null,
      },
      {
        principalId: id.root,
        email: 'root@test',
        displayName: 'Root',
        role: 'admin',
        joined: true,
        orgRole: 'owner',
        title: 'Founder',
        timezone: 'Europe/Bucharest',
        lastActiveAt: null,
      },
      {
        principalId: id.vi,
        email: 'vi@test',
        displayName: 'Vi',
        role: 'viewer',
        joined: false,
        orgRole: null,
        title: null,
        timezone: null,
        lastActiveAt: null,
      },
    ]);
  });

  it('fills lastActiveAt for an admin who asks: their events and those of agents acting for them', async () => {
    const { data } = await listMembers(ctx, admin(), { activity: true });
    const last = new Map(data.map((member) => [member.email, member.lastActiveAt]));
    expect(last.get('ed@test')).toBe('2026-11-02T09:00:00.000Z');
    expect(last.get('vi@test')).toBeNull();
    // The member.list recorded by the test above is newer than root's seeded event.
    expect(Date.parse(last.get('root@test') as string)).toBeGreaterThan(
      Date.parse('2026-11-01T10:00:00Z'),
    );
  });

  it('leaves lastActiveAt null for a member who is not an admin', async () => {
    const { data } = await listMembers(ctx, person(id.ed, 'ed@test', 'editor'), { activity: true });
    expect(data.map((member) => member.lastActiveAt)).toEqual([null, null, null]);
  });

  it('gives each member their groups when asked, and only then', async () => {
    const { data } = await listMembers(ctx, admin(), { groups: true });
    const groups = new Map(data.map((member) => [member.email, member.groups]));
    expect(groups.get('ed@test')).toEqual([{ id: id.team, name: 'team' }]);
    expect(groups.get('root@test')).toEqual([]);
    const plain = await listMembers(ctx, admin());
    expect(plain.data.some((member) => 'groups' in member)).toBe(false);
  });

  it('gives addMember and the group member reads the same fields', async () => {
    const added = await addMember(ctx, admin(), { email: 'new@test', role: 'viewer' });
    expect(added).toEqual({
      principalId: expect.any(String),
      email: 'new@test',
      displayName: 'new',
      role: 'viewer',
      joined: false,
      orgRole: null,
      title: null,
      timezone: null,
      lastActiveAt: null,
    });
    const { data } = await listGroupMembers(ctx, admin(), { id: id.team });
    expect(data.map((m) => [m.email, m.joined, m.orgRole, m.lastActiveAt])).toEqual([
      ['ed@test', true, null, null],
      ['vi@test', false, null, null],
    ]);
    const joined = await addGroupMember(ctx, admin(), { id: id.team, email: 'root@test' });
    expect(joined).toMatchObject({
      email: 'root@test',
      joined: true,
      orgRole: 'owner',
      title: 'Founder',
      timezone: 'Europe/Bucharest',
      lastActiveAt: null,
    });
  });
});

describe('changing a role', () => {
  it('changes it, answers the member and records member.role', async () => {
    const changed = await updateMember(ctx, admin(), { principalId: id.vi, role: 'editor' });
    expect(changed).toMatchObject({
      principalId: id.vi,
      email: 'vi@test',
      role: 'editor',
      joined: false,
      lastActiveAt: null,
    });
    expect(
      await count(sql`
        select count(*)::int as n from workspace_members
         where workspace_id = ${id.ws} and principal_id = ${id.vi} and role = 'editor'`),
    ).toBe(1);
    const [event] = await seed.execute<{ resource_id: string; detail: unknown }>(sql`
      select resource_id, detail from audit_events
       where workspace_id = ${id.ws} and action = 'member.role' order by seq desc limit 1`);
    expect(event).toEqual({ resource_id: id.vi, detail: { from: 'viewer', to: 'editor' } });
  });

  it('refuses a member who is not an admin, and an agent', async () => {
    await expect(
      updateMember(ctx, person(id.ed, 'ed@test', 'editor'), { principalId: id.vi, role: 'admin' }),
    ).rejects.toMatchObject({ code: 'forbidden', message: 'Only a workspace admin can do this' });
    await expect(
      updateMember(ctx, agent(), { principalId: id.vi, role: 'admin' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('answers not_found for someone who is not a member here, as for an id that does not exist', async () => {
    for (const principalId of [id.out, randomUUID()]) {
      await expect(
        updateMember(ctx, admin(), { principalId, role: 'viewer' }),
      ).rejects.toMatchObject({ code: 'not_found', message: 'No such member' });
    }
  });

  it('keeps the last admin an admin', async () => {
    await expect(
      updateMember(ctx, admin(), { principalId: id.root, role: 'editor' }),
    ).rejects.toMatchObject({ code: 'conflict', message: 'A workspace needs at least one admin' });
  });
});

describe('leaving', () => {
  it('refuses an agent', async () => {
    await expect(leaveWorkspace(ctx, agent())).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('takes the member out with their groups, grants and agent keys', async () => {
    await leaveWorkspace(ctx, person(id.ed, 'ed@test', 'editor'));
    const [ws, ed] = [id.ws, id.ed];
    expect(
      await count(sql`select count(*)::int as n from workspace_members
                       where workspace_id = ${ws} and principal_id = ${ed}`),
    ).toBe(0);
    expect(
      await count(sql`select count(*)::int as n from group_members
                       where workspace_id = ${ws} and principal_id = ${ed}`),
    ).toBe(0);
    expect(
      await count(sql`select count(*)::int as n from grants
                       where workspace_id = ${ws} and grantee_kind = 'principal' and grantee_id = ${ed}`),
    ).toBe(0);
    expect(
      await count(sql`select count(*)::int as n from agent_keys
                       where agent_principal_id = ${id.edClaude} and revoked_at is null`),
    ).toBe(0);
    expect(
      await count(sql`select count(*)::int as n from principals
                       where id = ${ed} and current_workspace_id is null`),
    ).toBe(1);
    const events = await seed.execute<{ actor: string; resource_id: string; detail: unknown }>(sql`
      select actor_principal_id as actor, resource_id, detail from audit_events
       where workspace_id = ${ws} and action = 'member.leave'`);
    expect([...events]).toEqual([{ actor: ed, resource_id: ed, detail: { revokedKeys: 1 } }]);
  });

  it('keeps the last admin, and lets an admin go once another admin stays', async () => {
    await expect(leaveWorkspace(ctx, admin())).rejects.toMatchObject({
      code: 'conflict',
      message: 'A workspace needs at least one admin',
    });
    await updateMember(ctx, admin(), { principalId: id.vi, role: 'admin' });
    await leaveWorkspace(ctx, admin());
    expect(
      await count(sql`select count(*)::int as n from workspace_members
                       where workspace_id = ${id.ws} and role = 'admin'`),
    ).toBe(1);
  });
});

it('lets only onebrain_app run the two functions', async () => {
  const [row] = await seed.execute<Record<string, boolean>>(sql`select
    has_function_privilege('onebrain_app', 'member_org_roles()', 'execute') as app_roles,
    has_function_privilege('onebrain_app', 'leave_workspace()', 'execute') as app_leave,
    has_function_privilege('onebrain_worker', 'member_org_roles()', 'execute') as worker_roles,
    has_function_privilege('onebrain_loop', 'leave_workspace()', 'execute') as loop_leave`);
  expect(row).toEqual({ app_roles: true, app_leave: true, worker_roles: false, loop_leave: false });
});
