import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getMe, setCurrentWorkspace } from '../src/identity/me.ts';
import { createOrganization } from '../src/identity/organizations.ts';
import { createWorkspace } from '../src/identity/workspaces.ts';
import { type Ctx, LocalKeyStore, type UserSession } from '../src/index.ts';
import { testCaller } from './helpers.ts';

let ctx: Ctx;
let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
const id = {} as Record<'org' | 'ws' | 'root' | 'a' | 'bot', string>;
const session = (principalId: string, email: string, displayName: string): UserSession => ({
  principalId,
  email,
  displayName,
  requestId: 'test',
  via: 'rest',
});

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  const app = database.connect('app'); // onebrain_app
  const one = async (query: SQL) =>
    ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.ws = await one(
    sql`insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso') returning id`,
  );
  id.root = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'root@test', 'Root') returning id`,
  );
  id.a = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'a@test', 'A') returning id`,
  );
  await seed.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${id.ws}, ${id.a}, 'editor')`,
  );
  id.bot = await one(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id) values ('agent', 'a-claude', ${id.ws}, 'user', ${id.a}) returning id`,
  );
  ctx = {
    db: app,
    env: loadEnv({ ONEBRAIN_PLATFORM_ADMINS: 'Root@test, other@test' }),
  } as unknown as Ctx;
});
afterAll(() => database?.drop()); // closes both pools

it('lets a platform admin create an organization and nobody else', async () => {
  const org = await createOrganization(ctx, session(id.root, 'root@test', 'Root'), {
    name: 'Second',
  });
  expect(org).toMatchObject({ name: 'Second', region: 'eu' });
  expect((await getMe(ctx, session(id.root, 'root@test', 'Root'))).organizations).toEqual([
    { id: org.id, name: 'Second', role: 'owner' },
  ]);
  await expect(
    createOrganization(ctx, session(id.a, 'a@test', 'A'), { name: 'Nope' }),
  ).rejects.toMatchObject({ code: 'forbidden' });
});

it('describes an agent as acting for its person', async () => {
  const caller = testCaller({
    principalId: id.bot,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: id.a,
    actsAs: id.a,
  });
  const me = await getMe(ctx, caller);
  expect(me).toEqual({
    principal: {
      id: id.bot,
      kind: 'agent',
      displayName: 'a-claude',
      email: null,
      title: null,
      timezone: null,
    },
    actsFor: { id: id.a, displayName: 'A', email: 'a@test' },
    currentWorkspace: { id: id.ws, slug: 'kenso', name: 'Kenso' },
    workspaces: [
      {
        id: id.ws,
        slug: 'kenso',
        name: 'Kenso',
        role: 'editor',
        organizationId: id.org,
        orgRole: null,
      },
    ],
    organizations: [],
  });
});

it('refuses an agent key the organization routes and switching workspace', async () => {
  const agent = testCaller({ principalId: id.bot, kind: 'agent', workspaceId: id.ws });
  await expect(createOrganization(ctx, agent, { name: 'Bots' })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(
    createWorkspace(ctx, agent, { organization: id.org, name: 'Bots', slug: 'bots' }),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(setCurrentWorkspace(ctx, agent, { workspace: 'kenso' })).rejects.toMatchObject({
    code: 'invalid_request',
  });
});

it('refuses a reserved or malformed slug in createWorkspace itself, whoever calls it', async () => {
  // root@test owns the organization Second (first test), so only the slug stands in the way.
  const root = session(id.root, 'root@test', 'Root');
  const [second] = await seed.execute<{ id: string }>(
    sql`select id from organizations where name = 'Second'`,
  );
  const before = await seed.execute(sql`select 1 from workspaces`);
  for (const slug of ['api', 'signin', 'desktop', 'Not A Slug', 'a', '']) {
    await expect(
      createWorkspace(ctx, root, { organization: second?.id as string, name: 'Taken', slug }),
      slug,
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  expect((await seed.execute(sql`select 1 from workspaces`)).length).toBe(before.length);
  // The same caller with a free slug gets the workspace: the slug was the only refusal.
  const file = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(file, randomBytes(32).toString('base64'));
  const made = await createWorkspace({ ...ctx, keys: new LocalKeyStore(file) }, root, {
    organization: second?.id as string,
    name: 'Apis',
    slug: 'apis',
  });
  expect(made).toMatchObject({ slug: 'apis', organizationId: second?.id });
});

it('refuses a workspace to an organization member who is not an owner or admin', async () => {
  await seed.execute(
    sql`insert into organization_members (organization_id, principal_id, role) values (${id.org}, ${id.a}, 'member')`,
  );
  await expect(
    createWorkspace(ctx, session(id.a, 'a@test', 'A'), {
      organization: id.org,
      name: 'Mine',
      slug: 'mine',
    }),
  ).rejects.toMatchObject({ code: 'forbidden' });
});
