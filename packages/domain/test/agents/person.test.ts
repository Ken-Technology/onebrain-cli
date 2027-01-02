// The person of a team agent (setAgentPerson): who may give one, to whom, and that it never makes
// the agent act as that person.
import { randomUUID } from 'node:crypto';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listAgents, setAgentPerson } from '../../src/agents/agents.ts';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { addMember, leaveWorkspace, removeMember } from '../../src/identity/members.ts';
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
  | 'outsider'
  | 'ci'
  | 'laptop'
  | 'gone'
  | 'goneLaptop'
  | 'theirs',
  string
>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
const person = (principalId: string, email: string, role: 'admin' | 'editor') =>
  testCaller({
    principalId,
    email,
    displayName: email,
    role,
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
  });
const root = () => person(id.root, 'root@test', 'admin');
const personOf = async (agentId: string) =>
  (await listAgents(ctx, root())).data.find((agent) => agent.id === agentId)?.person;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app') } as unknown as Ctx; // onebrain_app
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  const workspace = (slug: string) =>
    one(sql`insert into workspaces (organization_id, name, slug)
      values (${id.org}, ${slug}, ${slug}) returning id`);
  const user = (name: string) =>
    one(sql`insert into principals (kind, email, display_name)
      values ('user', ${`${name}@test`}, ${name}) returning id`);
  id.ws = await workspace('kenso');
  id.other = await workspace('other');
  id.root = await user('root');
  id.ed = await user('ed');
  id.vi = await user('vi');
  id.outsider = await user('outsider');
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.ws}, ${id.root}, 'admin'), (${id.ws}, ${id.ed}, 'editor'),
           (${id.ws}, ${id.vi}, 'viewer'), (${id.other}, ${id.outsider}, 'admin')`);
  const agent = (name: string, ws: string, owner: string | null, deleted = false) =>
    one(sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id, deleted_at)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner},
              ${deleted ? sql`now()` : null}) returning id`);
  id.ci = await agent('ci', id.ws, null);
  id.laptop = await agent('laptop', id.ws, id.ed);
  id.gone = await agent('gone', id.ws, null, true);
  id.goneLaptop = await agent('gone-laptop', id.ws, id.ed, true);
  id.theirs = await agent('theirs', id.other, null);
});
afterAll(() => database?.drop()); // closes every pool

it('gives a team agent a person, changes it and takes it back, each with one audit event', async () => {
  expect(await personOf(id.ci)).toBeNull();
  const ed = { id: id.ed, email: 'ed@test' };
  expect(await setAgentPerson(ctx, root(), { agentId: id.ci, personId: id.ed })).toMatchObject({
    id: id.ci,
    ownerKind: 'workspace',
    owner: null,
    person: ed,
  });
  expect(await personOf(id.ci)).toEqual(ed);
  await setAgentPerson(ctx, root(), { agentId: id.ci, personId: id.vi });
  expect(await personOf(id.ci)).toEqual({ id: id.vi, email: 'vi@test' });
  await setAgentPerson(ctx, root(), { agentId: id.ci, personId: null });
  expect(await personOf(id.ci)).toBeNull();
  const events = await seed.execute<{ resource_id: string; detail: unknown }>(sql`
    select resource_id, detail from audit_events where action = 'agent.person' order by seq`);
  expect([...events]).toEqual(
    [id.ed, id.vi, null].map((personId) => ({ resource_id: id.ci, detail: { personId } })),
  );
});

it('never makes the agent act as its person', async () => {
  await setAgentPerson(ctx, root(), { agentId: id.ci, personId: id.ed });
  const { key } = await createKey(ctx, root(), { agentId: id.ci });
  expect(await authenticateAgentKey(ctx, key, 'kenso', 'mcp')).toMatchObject({
    actsAs: id.ci,
    ownerPrincipalId: null,
    role: null,
  });
});

it('answers the same for a person of another team and for one that does not exist', async () => {
  for (const personId of [id.outsider, randomUUID(), id.ci, 'nobody']) {
    await expect(setAgentPerson(ctx, root(), { agentId: id.ci, personId })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'Pick a person who is on this team',
    });
  }
  expect(await personOf(id.ci)).toEqual({ id: id.ed, email: 'ed@test' });
});

it('refuses an agent that has an owner, and one that is not there', async () => {
  await expect(
    setAgentPerson(ctx, root(), { agentId: id.laptop, personId: id.vi }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  for (const agentId of [id.goneLaptop, id.theirs, randomUUID(), 'nothing']) {
    await expect(setAgentPerson(ctx, root(), { agentId, personId: id.ed })).rejects.toMatchObject({
      code: 'not_found',
      message: 'No such agent',
    });
  }
});

it('gives a deleted team agent a person too, and takes them back', async () => {
  // What it left is still there (test/access-rules/agent-person.test.ts).
  expect(await setAgentPerson(ctx, root(), { agentId: id.gone, personId: id.ed })).toMatchObject({
    id: id.gone,
    deleted: true,
    person: { id: id.ed, email: 'ed@test' },
  });
  expect(await personOf(id.gone)).toEqual({ id: id.ed, email: 'ed@test' });
  expect(await setAgentPerson(ctx, root(), { agentId: id.gone, personId: null })).toMatchObject({
    deleted: true,
    person: null,
  });
  // Nobody is its person and nothing of it is stuck, so the list has it no more.
  expect(await personOf(id.gone)).toBeUndefined();
});

it("refuses One Brain's own agent, as nobody is the person of what it learns", async () => {
  const own = await one(sql`
    with agent as (
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'one-brain', ${id.ws}, 'workspace') returning id)
    insert into loop_settings (workspace_id, agent_id) select ${id.ws}, id from agent
    returning agent_id as id`);
  await expect(
    setAgentPerson(ctx, root(), { agentId: own, personId: id.ed }),
  ).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'This agent is One Brain itself, which has no person',
  });
  expect(await personOf(own)).toBeNull();
});

it('is for admins who are people only, in Postgres too', async () => {
  const editor = person(id.ed, 'ed@test', 'editor');
  const agent = testCaller({
    principalId: id.laptop,
    kind: 'agent',
    role: 'admin',
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
    ownerPrincipalId: id.root,
    actsAs: id.root,
  });
  // The last one claims a role that the database does not know of.
  for (const caller of [editor, agent, person(id.ed, 'ed@test', 'admin')]) {
    await expect(
      setAgentPerson(ctx, caller, { agentId: id.ci, personId: id.vi }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  }
  // An admin, but not on the page: a program on their machine can hold any of these.
  const before = await personOf(id.ci);
  for (const via of ['mcp', 'api', 'cli', 'desktop']) {
    await expect(
      setAgentPerson(ctx, { ...root(), via }, { agentId: id.ci, personId: id.vi }),
    ).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Only a person signed in to the admin page can do this',
    });
  }
  expect(await personOf(id.ci)).toEqual(before);
  const [may] = await seed.execute<Record<string, boolean>>(sql`select
    has_function_privilege('onebrain_app', 'set_agent_person(uuid, uuid)', 'execute') as app,
    has_function_privilege('onebrain_worker', 'set_agent_person(uuid, uuid)', 'execute') as worker,
    has_function_privilege('onebrain_loop', 'set_agent_person(uuid, uuid)', 'execute') as loop`);
  expect(may).toEqual({ app: true, worker: false, loop: false });
});

it('ends when the person is removed or leaves, and does not come back with them', async () => {
  await setAgentPerson(ctx, root(), { agentId: id.ci, personId: id.ed });
  await removeMember(ctx, root(), { principalId: id.ed });
  expect(await personOf(id.ci)).toBeNull();
  await addMember(ctx, root(), { email: 'ed@test', role: 'editor' });
  expect(await personOf(id.ci)).toBeNull();
  await setAgentPerson(ctx, root(), { agentId: id.ci, personId: id.ed });
  await leaveWorkspace(ctx, person(id.ed, 'ed@test', 'editor'));
  expect(await personOf(id.ci)).toBeNull();
});
