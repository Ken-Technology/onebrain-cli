// packages/db/sql/255-stier-latency.sql: with app.readable_per_request on, the readable set is
// kept for the whole transaction, its own writes included; without it, for one snapshot, as before.
// A write of its own to nodes, grants or members ends either (342-readable-after-write.sql,
// readable-after-write.test.ts).
import type postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws = '';
let viewer = '';
let notes = '';

function begin<T>(
  perRequest: boolean,
  fn: (sql: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return app.begin(async (sql) => {
    await sql`select set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${viewer}, true),
                     set_config('app.acts_as', ${viewer}, true)`;
    if (perRequest) await sql`select set_config('app.readable_per_request', 'on', true)`;
    return fn(sql);
  }) as Promise<T>;
}
const paths = async (sql: postgres.TransactionSql) =>
  (await sql`select path from nodes order by path`).map((row) => row.path as string);
const restrict = (access: 'restricted' | 'open') =>
  seed`update nodes set access = ${access} where id = ${notes}`;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await seed`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`;
  ws = workspace?.id;
  const person = async (name: string, role: string) => {
    const [row] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    return row?.id as string;
  };
  const owner = await person('admin', 'admin'); // owns the nodes, so the viewer's sight is by role only
  viewer = await person('v', 'viewer');
  const [folder] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${ws}, null, 'folder', 'notes', 'notes', '{}'::uuid[], ${owner}, 'workspace', 'open', 'inherit')
    returning id`;
  notes = folder?.id;
  await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${ws}, ${notes}, 'file', 'team.md', 'notes/team.md', ${`{${notes}}`}::uuid[], ${owner}, 'workspace', null, null)`;
});
afterAll(() => database?.drop());
// Each test restricts the folder; open it again even when a test fails halfway.
afterEach(() => restrict('open'));

describe('readable_node_ids and app.readable_per_request', () => {
  it('keeps the set for the whole transaction with the setting, keyed without the snapshot', async () => {
    await begin(true, async (sql) => {
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
      await restrict('restricted'); // another transaction commits: the snapshot changes
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
      const [row] = await sql`select current_setting('app.readable_sorted_key', true) as key`;
      expect(row?.key).toBe(`${ws} ${viewer} request`);
    });
    expect(await begin(true, paths)).toEqual([]); // the next request sees the change
  });

  it('computes it again for each new snapshot without the setting, as before', async () => {
    await begin(false, async (sql) => {
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
      await restrict('restricted');
      expect(await paths(sql)).toEqual([]);
    });
  });

  it('keeps it after the transaction writes, with the setting (a search writes no access)', async () => {
    await begin(true, async (sql) => {
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
      await sql`select pg_current_xact_id()`; // the transaction now has an id, as after recordUse's first row
      await restrict('restricted');
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
    });
  });

  it('computes it again for a new snapshot once the transaction has written, without the setting', async () => {
    await begin(false, async (sql) => {
      await sql`select pg_current_xact_id()`;
      expect(await paths(sql)).toEqual(['notes', 'notes/team.md']);
      await restrict('restricted');
      expect(await paths(sql)).toEqual([]);
    });
  });
});
