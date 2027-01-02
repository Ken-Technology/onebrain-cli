// listMembers with groups: every member's groups by name, matched to them in one pass over the
// memberships (DEV-35560). On the real database, at a size where a pass for each member shows.
import type { Caller } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listMembers } from '../../src/identity/members.ts';
import type { Ctx } from '../../src/index.ts';
import { testCaller } from '../helpers.ts';

/** The people of the workspace big. A pass over its memberships for each of them took 1.2 s. */
const PEOPLE = 3_000;
const GROUPS = 300;

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<'ws' | 'big' | 'root' | 'ana' | 'bob' | 'cy', string>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
const admin = (workspace: 'kenso' | 'big'): Caller =>
  testCaller({
    principalId: id.root,
    email: 'root@test',
    workspaceId: workspace === 'kenso' ? id.ws : id.big,
    workspaceSlug: workspace,
  });

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app') } as unknown as Ctx; // onebrain_app
  const org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  const workspace = (slug: string) =>
    one(sql`
      insert into workspaces (organization_id, name, slug) values (${org}, ${slug}, ${slug})
      returning id`);
  id.ws = await workspace('kenso');
  id.big = await workspace('big');
  const person = (name: string) =>
    one(sql`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name})
      returning id`);
  for (const name of ['root', 'ana', 'bob', 'cy'] as const) id[name] = await person(name);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.ws}, ${id.root}, 'admin'), (${id.ws}, ${id.ana}, 'editor'),
           (${id.ws}, ${id.bob}, 'editor'), (${id.ws}, ${id.cy}, 'viewer'),
           (${id.big}, ${id.root}, 'admin'), (${id.big}, ${id.bob}, 'editor')`);
  // kenso: ana joined sales first, then design, then ops. bob is in ops, cy in none. In big, bob is in
  // a group of that workspace.
  await seed.execute(sql`
    insert into groups (workspace_id, name)
    values (${id.ws}, 'sales'), (${id.ws}, 'design'), (${id.ws}, 'ops'), (${id.ws}, 'empty'),
           (${id.big}, 'elsewhere')`);
  await seed.execute(sql`
    insert into group_members (workspace_id, group_id, principal_id)
    select g.workspace_id, g.id, p.id
      from (values ('sales', 'ana', 1), ('design', 'ana', 2), ('ops', 'ana', 3), ('ops', 'bob', 4),
                   ('elsewhere', 'bob', 5)) as m(team, person, at)
      join groups g on g.name = m.team
      join principals p on p.email = m.person || '@test'
     order by m.at`);

  // big: 3,000 people in 300 groups, two groups a person but root, who is in none.
  await seed.execute(sql`
    with people as (
      insert into principals (kind, email, display_name)
      select 'user', 'person-' || i || '@big.test', 'Person ' || i
        from generate_series(1, ${PEOPLE - 2}) i
      returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${id.big}, id, 'editor' from people`);
  await seed.execute(sql`
    insert into groups (workspace_id, name)
    select ${id.big}, 'team-' || lpad(i::text, 3, '0') from generate_series(1, ${GROUPS}) i`);
  await seed.execute(sql`
    with people as (
      select principal_id as id, row_number() over (order by principal_id) as i
        from workspace_members where workspace_id = ${id.big} and principal_id <> ${id.root}),
    teams as (
      select id, row_number() over (order by name) as i
        from groups where workspace_id = ${id.big} and name like 'team-%')
    insert into group_members (workspace_id, group_id, principal_id)
    select ${id.big}, t.id, p.id
      from people p cross join (values (1), (7)) as k(step)
      join teams t on t.i = 1 + (p.i * k.step) % ${GROUPS}
    on conflict do nothing`);
});
afterAll(() => database?.drop()); // closes every pool

it('gives each member the groups of this workspace they are in, by name, and none to who is in none', async () => {
  const { data } = await listMembers(ctx, admin('kenso'), { groups: true });
  const groups = new Map(data.map((member) => [member.email, member.groups]));
  expect(groups.get('ana@test')?.map((group) => group.name)).toEqual(['design', 'ops', 'sales']);
  expect(groups.get('bob@test')?.map((group) => group.name)).toEqual(['ops']);
  expect(groups.get('cy@test')).toEqual([]);
  expect(groups.get('root@test')).toEqual([]);
  // The same group for the two who are in it, and each member a list of their own.
  expect(groups.get('ana@test')?.[1]).toEqual(groups.get('bob@test')?.[0]);
  expect(groups.get('cy@test')).not.toBe(groups.get('root@test'));
  expect(Object.keys(groups.get('bob@test')?.[0] ?? {})).toEqual(['id', 'name']);
});

it('gives 3,000 people what the database says of each of them', async () => {
  const { data } = await listMembers(ctx, admin('big'), { groups: true });
  expect(data).toHaveLength(PEOPLE);
  const said = await seed.execute<{ member: string; groups: { id: string; name: string }[] }>(sql`
    select m.principal_id as member,
           coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name) order by g.name)
                      filter (where g.id is not null), '[]') as groups
      from workspace_members m
      left join group_members gm on gm.principal_id = m.principal_id and gm.workspace_id = m.workspace_id
      left join groups g on g.id = gm.group_id
     where m.workspace_id = ${id.big}
     group by m.principal_id`);
  const expected = new Map([...said].map((row) => [row.member, row.groups]));
  expect(new Map(data.map((member) => [member.principalId, member.groups]))).toEqual(expected);
  // Nearly everyone is in two groups, bob in one more, and root in none.
  expect(data.reduce((all, member) => all + (member.groups?.length ?? 0), 0)).toBeGreaterThan(
    PEOPLE * 1.9,
  );
  expect(data.find((member) => member.email === 'root@test')?.groups).toEqual([]);
});

it('takes about as long with the groups as without them at 3,000 people', async () => {
  // In turns, and the fastest of each: both wait for the same database and the same machine. The
  // groups cost one more read of 6,000 rows: 1.3 to 1.5 times the call without them. A pass over
  // those rows for each member took 44 times that call (1,250 ms against 29 ms),
  // and it is this process's own work, so it stays as many times on a machine many times slower.
  const fastest = { plain: Number.POSITIVE_INFINITY, groups: Number.POSITIVE_INFINITY };
  for (let turn = 0; turn < 4; turn += 1) {
    for (const what of ['plain', 'groups'] as const) {
      const started = performance.now();
      await listMembers(ctx, admin('big'), { groups: what === 'groups' });
      fastest[what] = Math.min(fastest[what], performance.now() - started);
    }
  }
  expect(fastest.groups).toBeLessThan(fastest.plain * 5);
});
