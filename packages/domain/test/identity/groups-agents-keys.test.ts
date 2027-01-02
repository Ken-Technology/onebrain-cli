import { randomUUID } from 'node:crypto';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, listAgents, updateAgent } from '../../src/agents/agents.ts';
import { listAllKeys } from '../../src/agents/keys.ts';
import { groupRules, updateGroup } from '../../src/identity/groups.ts';
import type { Ctx } from '../../src/index.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<
  | 'org'
  | 'ws'
  | 'other'
  | 'root'
  | 'ed'
  | 'vi'
  | 'team'
  | 'ops'
  | 'elsewhere'
  | 'edClaude'
  | 'ciBot'
  | 'goneBot'
  | 'otherBot',
  string
>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
/** A person of the workspace kenso. */
const person = (principalId: string, email: string, role: 'admin' | 'editor' | 'viewer') =>
  testCaller({
    principalId,
    email,
    displayName: email,
    role,
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
  });
const root = () => person(id.root, 'root@test', 'admin');
const ed = () => person(id.ed, 'ed@test', 'editor');
const vi = () => person(id.vi, 'vi@test', 'viewer');
/** ed-claude, the agent ed owns. */
const agent = () =>
  testCaller({
    principalId: id.edClaude,
    kind: 'agent',
    displayName: 'ed-claude',
    email: null,
    role: 'editor',
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
    ownerPrincipalId: id.ed,
    actsAs: id.ed,
  });
async function lastEvent(action: string) {
  const [event] = await seed.execute<{
    resource_kind: string;
    resource_id: string | null;
    detail: unknown;
  }>(sql`
    select resource_kind, resource_id, detail from audit_events
     where workspace_id = ${id.ws} and action = ${action} order by seq desc limit 1`);
  return event;
}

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
  id.root = await one(sql`
    insert into principals (kind, email, display_name) values ('user', 'root@test', 'Root') returning id`);
  id.ed = await one(sql`
    insert into principals (kind, email, display_name) values ('user', 'ed@test', 'Ed') returning id`);
  id.vi = await one(sql`
    insert into principals (kind, email, display_name) values ('user', 'vi@test', 'Vi') returning id`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.ws}, ${id.root}, 'admin'), (${id.ws}, ${id.ed}, 'editor'),
           (${id.ws}, ${id.vi}, 'viewer'), (${id.other}, ${id.root}, 'admin')`);
  id.team = await one(
    sql`insert into groups (workspace_id, name) values (${id.ws}, 'team') returning id`,
  );
  id.ops = await one(
    sql`insert into groups (workspace_id, name) values (${id.ws}, 'ops') returning id`,
  );
  id.elsewhere = await one(sql`
    insert into groups (workspace_id, name) values (${id.other}, 'elsewhere') returning id`);
  await seed.execute(sql`
    insert into group_members (workspace_id, group_id, principal_id) values (${id.ws}, ${id.team}, ${id.ed})`);
  id.edClaude = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${id.ws}, 'user', ${id.ed}) returning id`);
  id.ciBot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'ci-bot', ${id.ws}, 'workspace') returning id`);
  id.goneBot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id, deleted_at)
    values ('agent', 'gone-bot', ${id.ws}, 'user', ${id.ed}, now()) returning id`);
  id.otherBot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'other-bot', ${id.other}, 'workspace') returning id`);
  await seed.execute(sql`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, created_at, revoked_at)
    values (${id.ws}, ${id.edClaude}, 'edClaudeKey1', 'not-a-hash', '{read}'::text[], '2026-11-10T00:00:00Z', null),
           (${id.ws}, ${id.ciBot}, 'ciBotKey0001', 'not-a-hash', '{read}'::text[], '2026-11-09T00:00:00Z', null),
           (${id.ws}, ${id.goneBot}, 'goneBotKey01', 'not-a-hash', '{read}'::text[], '2026-11-08T00:00:00Z', now()),
           (${id.other}, ${id.otherBot}, 'otherBotKey1', 'not-a-hash', '{read}'::text[], '2026-11-11T00:00:00Z', null)`);
});
afterAll(() => database?.drop()); // closes every pool

// The tests run in file order and build on each other: the renamed group, the created agents and
// their descriptions. Do not reorder them.
describe('renaming a group', () => {
  it('renames it, answers the group with its member count, and records group.rename', async () => {
    expect(await updateGroup(ctx, root(), { id: id.team, name: 'core' })).toEqual({
      id: id.team,
      name: 'core',
      memberCount: 1,
    });
    expect(await lastEvent('group.rename')).toEqual({
      resource_kind: 'group',
      resource_id: id.team,
      detail: {},
    });
  });

  it('renames a group to its own name', async () => {
    expect(await updateGroup(ctx, root(), { id: id.team, name: 'core' })).toEqual({
      id: id.team,
      name: 'core',
      memberCount: 1,
    });
  });

  it('refuses a name another group has', async () => {
    await expect(updateGroup(ctx, root(), { id: id.ops, name: 'core' })).rejects.toMatchObject({
      code: 'conflict',
      message: 'A group with that name already exists',
    });
  });

  it('answers not_found for a group of another workspace, as for an id that is no group', async () => {
    for (const group of [id.elsewhere, randomUUID()]) {
      await expect(updateGroup(ctx, root(), { id: group, name: 'x' })).rejects.toMatchObject({
        code: 'not_found',
        message: 'No such group',
      });
    }
  });

  it('refuses a member who is not an admin, and an agent', async () => {
    await expect(updateGroup(ctx, ed(), { id: id.ops, name: 'mine' })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Only a workspace admin can do this',
    });
    await expect(updateGroup(ctx, agent(), { id: id.ops, name: 'mine' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('the access rules that use a group', () => {
  const rule = (groups: string[], people: string[], state = 'active', ws = id.ws) =>
    seed.execute(sql`
      insert into access_rules (workspace_id, sentence_enc, state, group_ids, principal_ids, created_by)
      values (${ws}, '\\x00'::bytea, ${state}, ${`{${groups.join(',')}}`}::uuid[],
              ${`{${people.join(',')}}`}::uuid[], ${id.root})`);

  it('counts the rules not removed: those that admit nobody without it, and the others', async () => {
    const ask = () => groupRules(ctx, root(), { id: id.team });
    expect(await ask()).toEqual({ nobody: 0, others: 0 });
    await rule([id.team], [], 'removed');
    await rule([id.ops], []);
    await rule([id.team], []);
    await rule([id.team], [], 'draft');
    expect(await ask()).toEqual({ nobody: 2, others: 0 });
    expect(await lastEvent('group.rule.list')).toEqual({
      resource_kind: 'group',
      resource_id: id.team,
      detail: { count: 2 },
    });
    await rule([id.team], [id.ed]);
    expect(await ask()).toEqual({ nobody: 2, others: 1 });
    expect(await groupRules(ctx, root(), { id: id.ops })).toEqual({ nobody: 1, others: 0 });
    await rule([id.ops, id.team], []); // ed is in team, and nobody is in ops
    expect(await groupRules(ctx, root(), { id: id.ops })).toEqual({ nobody: 1, others: 1 });
    expect(await ask()).toEqual({ nobody: 3, others: 1 });
  });

  it('counts a deleted group, a group without people and a removed person as nobody', async () => {
    const group = (name: string) =>
      one(sql`insert into groups (workspace_id, name) values (${id.ws}, ${name}) returning id`);
    const [asked, other] = [await group('asked'), await group('other')];
    const ask = () => groupRules(ctx, root(), { id: asked });
    const gone = await one(sql`
      insert into principals (kind, email, display_name) values ('user', 'gone@test', 'Gone') returning id`);
    const join = (to: string, who: string) =>
      seed.execute(sql`
        insert into group_members (workspace_id, group_id, principal_id) values (${id.ws}, ${to}, ${who})`);

    await rule([asked, other], []);
    await rule([asked], [gone]); // never on this team, as after removeMember
    await rule([asked, randomUUID()], [randomUUID()]);
    await join(asked, id.vi); // whoever comes in by the group that goes does not count
    expect(await ask()).toEqual({ nobody: 3, others: 0 });

    await join(other, id.vi);
    expect(await ask()).toEqual({ nobody: 2, others: 1 });
    await seed.execute(sql`delete from groups where id = ${other}`);
    expect(await ask()).toEqual({ nobody: 3, others: 0 });
  });

  it('answers an admin only, and nothing of another workspace', async () => {
    for (const caller of [ed(), agent()]) {
      await expect(groupRules(ctx, caller, { id: id.team })).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    await rule([id.elsewhere], [], 'active', id.other);
    await expect(groupRules(ctx, root(), { id: id.elsewhere })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('agent descriptions', () => {
  it('creates an agent with a description, trimmed; blank or absent is null', async () => {
    const notes = await createAgent(ctx, ed(), {
      name: 'ed-notes',
      owner: 'ed@test',
      description: '  Takes notes  ',
    });
    expect(notes).toMatchObject({
      name: 'ed-notes',
      description: 'Takes notes',
      ownerKind: 'user',
    });
    expect((await createAgent(ctx, root(), { name: 'bare-bot' })).description).toBeNull();
    expect(
      (await createAgent(ctx, root(), { name: 'blank-bot', description: '   ' })).description,
    ).toBeNull();
  });

  it('lets the owner and an admin set it, and records agent.update', async () => {
    const set = await updateAgent(ctx, ed(), { id: id.edClaude, description: ' Reviews PRs ' });
    expect(set).toEqual({
      id: id.edClaude,
      name: 'ed-claude',
      description: 'Reviews PRs',
      ownerKind: 'user',
      owner: { id: id.ed, email: 'ed@test' },
    });
    expect(await lastEvent('agent.update')).toEqual({
      resource_kind: 'agent',
      resource_id: id.edClaude,
      detail: { description: true },
    });
    expect(
      (await updateAgent(ctx, root(), { id: id.edClaude, description: null })).description,
    ).toBeNull();
    expect((await lastEvent('agent.update'))?.detail).toEqual({ description: false });
    expect(
      (await updateAgent(ctx, root(), { id: id.ciBot, description: 'Runs CI' })).description,
    ).toBe('Runs CI');
  });

  it('lists every live agent with its description', async () => {
    const { data } = await listAgents(ctx, root());
    expect(data.map((a) => [a.name, a.description])).toEqual([
      ['bare-bot', null],
      ['blank-bot', null],
      ['ci-bot', 'Runs CI'],
      ['ed-claude', null],
      ['ed-notes', 'Takes notes'],
    ]);
  });

  it('refuses whoever may not revoke the agent keys, and an agent', async () => {
    await expect(
      updateAgent(ctx, vi(), { id: id.edClaude, description: 'mine' }),
    ).rejects.toMatchObject({
      code: 'forbidden',
      message: "Only the agent's owner or a workspace admin can do this",
    });
    await expect(
      updateAgent(ctx, ed(), { id: id.ciBot, description: 'mine' }),
    ).rejects.toMatchObject({ code: 'forbidden', message: 'Only a workspace admin can do this' });
    await expect(
      updateAgent(ctx, agent(), { id: id.edClaude, description: 'mine' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('answers not_found for an agent of another workspace, a deleted one and an id that is no agent', async () => {
    for (const agentId of [id.otherBot, id.goneBot, randomUUID()]) {
      await expect(
        updateAgent(ctx, root(), { id: agentId, description: 'x' }),
      ).rejects.toMatchObject({ code: 'not_found', message: 'No such agent' });
    }
  });
});

describe('GET keys', () => {
  it('shows an admin every key of the live agents, newest first, each with its agent', async () => {
    const { data } = await listAllKeys(ctx, root());
    expect(data.map((k) => [k.keyId, k.agent])).toEqual([
      ['edClaudeKey1', { id: id.edClaude, displayName: 'ed-claude' }],
      ['ciBotKey0001', { id: id.ciBot, displayName: 'ci-bot' }],
    ]);
    expect(Object.keys(data[0] ?? {}).sort()).toEqual([
      'agent',
      'createdAt',
      'expiresAt',
      'id',
      'keyId',
      'lastUsedAt',
      'pathPrefix',
      'pauseReason',
      'pausedAt',
      'revokedAt',
      'scopes',
    ]);
    expect(await lastEvent('key.list')).toEqual({
      resource_kind: 'agent_key',
      resource_id: null,
      detail: { count: 2 },
    });
  });

  it('shows anyone else the keys of the agents they own, and nothing when they own none', async () => {
    expect((await listAllKeys(ctx, ed())).data.map((k) => k.keyId)).toEqual(['edClaudeKey1']);
    expect((await listAllKeys(ctx, vi())).data).toEqual([]);
  });

  it('refuses an agent', async () => {
    await expect(listAllKeys(ctx, agent())).rejects.toMatchObject({ code: 'forbidden' });
  });
});

it('lets only onebrain_app run set_agent_description', async () => {
  const [row] = await seed.execute<Record<string, boolean>>(sql`select
    has_function_privilege('onebrain_app', 'set_agent_description(uuid, text)', 'execute') as app,
    has_function_privilege('onebrain_worker', 'set_agent_description(uuid, text)', 'execute') as worker,
    has_function_privilege('onebrain_loop', 'set_agent_description(uuid, text)', 'execute') as loop`);
  expect(row).toEqual({ app: true, worker: false, loop: false });
});
