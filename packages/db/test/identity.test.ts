import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase } from '../src/testing.ts';

let seed: Sql; // superuser: inserts fixtures, row-level security does not apply
let app: Sql; // onebrain_app, what the API connects as
let drop: () => Promise<void>;
let org: string;
let kenso: string;
const p = {} as Record<'admin' | 'ed' | 'out' | 'bot' | 'adminBot', string>;

type As = { workspace?: string | null; principal: string; actsAs?: string };
/** Runs fn as onebrain_app with the settings withPrincipal (or withUser, workspace null) sets. */
function as<T>(who: As, fn: (sql: postgres.TransactionSql) => Promise<T>) {
  return app.begin(async (sql) => {
    if (who.workspace !== null) {
      await sql`select set_config('app.workspace_id', ${who.workspace ?? kenso}, true)`;
    }
    await sql`select set_config('app.principal_id', ${who.principal}, true),
                     set_config('app.acts_as', ${who.actsAs ?? who.principal}, true)`;
    return fn(sql);
  }) as Promise<T>;
}

/** The id column of the first row. */
const id = (rows: readonly { id?: string }[]) => rows[0]?.id as string;

beforeAll(async () => {
  const db = await createTestDatabase();
  seed = db.connect('admin').$client;
  app = db.connect('app').$client;
  drop = db.drop; // closes both pools, then drops the database
  org = id(await seed`insert into organizations (name) values ('Kenso') returning id`);
  kenso = id(
    await seed`insert into workspaces (organization_id, name, slug) values (${org}, 'Kenso', 'kenso') returning id`,
  );
  await seed`insert into workspaces (organization_id, name, slug) values (${org}, 'Other', 'other')`;
  for (const [name, role] of [
    ['admin', 'admin'],
    ['ed', 'editor'],
    ['out', null],
  ] as const) {
    p[name] = id(
      await seed`insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`,
    );
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${kenso}, ${p[name]}, ${role})`;
    }
  }
  await seed`insert into organization_members (organization_id, principal_id, role) values (${org}, ${p.admin}, 'owner')`;
  p.bot = id(
    await seed`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${kenso}, 'user', ${p.ed}) returning id`,
  );
  p.adminBot = id(
    await seed`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${kenso}, 'user', ${p.admin}) returning id`,
  );
});
afterAll(() => drop?.());

describe('20-identity.sql', () => {
  it('knows who is a workspace admin, and never counts an agent as one', async () => {
    const isAdmin = (who: As) =>
      as(who, async (sql) => (await sql`select is_workspace_admin() as ok`)[0]?.ok);
    expect(await isAdmin({ principal: p.admin })).toBe(true);
    expect(await isAdmin({ principal: p.ed })).toBe(false);
    expect(await isAdmin({ principal: p.adminBot, actsAs: p.admin })).toBe(false);
  });

  it('lets only an admin insert, change or delete groups and members', async () => {
    await expect(
      as(
        { principal: p.ed },
        (sql) => sql`insert into groups (workspace_id, name) values (${kenso}, 'x')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await as(
      { principal: p.admin },
      (sql) => sql`insert into groups (workspace_id, name) values (${kenso}, 'ops')`,
    );
    await expect(
      as({ principal: p.ed }, (sql) => sql`update groups set name = 'y'`),
    ).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      as({ principal: p.ed }, (sql) => sql`delete from workspace_members`),
    ).rejects.toMatchObject({
      code: 'OB403',
    });
    expect(await as({ principal: p.ed }, (sql) => sql`select name from groups`)).toHaveLength(1);
  });

  it('lets an admin delete a group, whose memberships go by cascade past the delete trigger', async () => {
    const group = id(
      await as(
        { principal: p.admin },
        (sql) =>
          sql`insert into groups (workspace_id, name) values (${kenso}, 'gone') returning id`,
      ),
    );
    await as(
      { principal: p.admin },
      (sql) =>
        sql`insert into group_members (workspace_id, group_id, principal_id) values (${kenso}, ${group}, ${p.ed})`,
    );
    await expect(
      as({ principal: p.ed }, (sql) => sql`delete from group_members where group_id = ${group}`),
    ).rejects.toMatchObject({ code: 'OB403' });
    await as({ principal: p.admin }, (sql) => sql`delete from groups where id = ${group}`);
    expect(await seed`select 1 from group_members where group_id = ${group}`).toHaveLength(0);
  });

  it('invites a person by email, as an admin only', async () => {
    const invite = (who: As) =>
      as(who, (sql) => sql`select invite_member('New@Test', 'viewer', null) as id`);
    await expect(invite({ principal: p.ed })).rejects.toMatchObject({ code: 'OB403' });
    await expect(invite({ principal: p.adminBot, actsAs: p.admin })).rejects.toMatchObject({
      code: 'OB403',
    });
    const invited = id(await invite({ principal: p.admin }));
    const [row] =
      await seed`select email, display_name, current_workspace_id from principals where id = ${invited}`;
    expect({ ...row }).toEqual({
      email: 'new@test',
      display_name: 'new',
      current_workspace_id: kenso,
    });
    await expect(
      as({ principal: p.admin }, (sql) => sql`select invite_member('new@test', 'viewer', null)`),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it("lists a person's workspaces and an agent's one workspace with its owner's role", async () => {
    const mine = await as(
      { workspace: null, principal: p.ed },
      (sql) => sql`select slug, role from my_workspaces()`,
    );
    expect([...mine]).toEqual([{ slug: 'kenso', role: 'editor' }]);
    const bots = await as(
      { principal: p.bot, actsAs: p.ed },
      (sql) => sql`select slug, role from my_workspaces()`,
    );
    expect([...bots]).toEqual([{ slug: 'kenso', role: 'editor' }]);
  });

  it('sets the current workspace only to one the person belongs to', async () => {
    const [none] = await as(
      { workspace: null, principal: p.ed },
      (sql) => sql`select set_current_workspace('other') as id`,
    );
    expect(none?.id).toBeNull();
    const [some] = await as(
      { workspace: null, principal: p.ed },
      (sql) => sql`select set_current_workspace('kenso') as id`,
    );
    expect(some?.id).toBe(kenso);
  });

  it('creates an organization owned by the caller and a workspace only for its owners and admins', async () => {
    const second = id(
      await as(
        { workspace: null, principal: p.out },
        (sql) => sql`select create_organization('Second') as id`,
      ),
    );
    const [owner] =
      await seed`select role from organization_members where organization_id = ${second}`;
    expect(owner?.role).toBe('owner');
    await expect(
      as(
        { workspace: null, principal: p.bot, actsAs: p.ed },
        (sql) => sql`select create_organization('Bots')`,
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
    const ws = crypto.randomUUID();
    const create = (who: string, slug: string) =>
      as(
        { workspace: ws, principal: who },
        (sql) => sql`select create_workspace(${ws}, ${org}, 'X', ${slug})`,
      );
    await expect(create(p.ed, 'x-space')).rejects.toMatchObject({ code: 'P0002' });
    await seed`insert into organization_members (organization_id, principal_id, role) values (${org}, ${p.ed}, 'member')`;
    await expect(create(p.ed, 'x-space')).rejects.toMatchObject({ code: 'OB403' });
    await create(p.admin, 'x-space');
    const [member] =
      await seed`select role from workspace_members where workspace_id = ${ws} and principal_id = ${p.admin}`;
    expect(member?.role).toBe('admin');
    await expect(
      as(
        { workspace: ws, principal: p.admin },
        (sql) => sql`select create_workspace(gen_random_uuid(), ${org}, 'Y', 'kenso')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
