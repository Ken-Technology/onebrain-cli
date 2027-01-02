// packages/db/sql/373-access-definers.sql: chunks_matching finds a workspace's chunks by their words,
// through the index, and gives only what the caller may read. The search joins the ids back to
// chunks as the caller, and that join must give exactly the rows the policy gives.
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Name = 'admin' | 'a' | 'v' | 'out';
const NAMES: Name[] = ['admin', 'a', 'v', 'out'];
let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws: string;
let other: string;
const who = {} as Record<Name, string>;
const chunk: Record<string, string> = {};

function as<T>(
  name: Name,
  fn: (sql: postgres.TransactionSql) => Promise<T>,
  workspace = ws,
): Promise<T> {
  return app.begin(async (sql) => {
    await sql`select set_config('app.workspace_id', ${workspace}, true),
                     set_config('app.principal_id', ${who[name]}, true),
                     set_config('app.acts_as', ${who[name]}, true)`;
    return fn(sql);
  }) as Promise<T>;
}
/** chunks_matching with no filter and no cut: every match it gives the caller. */
const matching = (sql: postgres.TransactionSql, query: string) =>
  sql`chunks_matching(${query}::tsquery, 1000, '{file,skill,memory}', '{}', '{}', '{}', '{}', false,
                      null, null, '{}') as hit(id)`;
const named = (ids: string[]) =>
  ids.map((id) => Object.keys(chunk).find((key) => chunk[key] === id) ?? id).sort();

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const workspace = async (slug: string) =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id as string;
  ws = await workspace('kenso');
  other = await workspace('kenso-two');
  for (const [name, role] of [
    ['admin', 'admin'],
    ['a', 'editor'],
    ['v', 'viewer'],
    ['out', null],
  ] as const) {
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    who[name] = person?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who[name]}, ${role})`;
    }
  }
  await seed`insert into workspace_members (workspace_id, principal_id, role) values (${other}, ${who.admin}, 'admin')`;
  const folder = async (workspaceId: string, name: string, access: string) =>
    (
      await seed`
        insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
        values (${workspaceId}, 'folder', ${name}, ${name}, ${who.admin}, 'workspace', ${access}, 'inherit') returning id`
    )[0]?.id as string;
  const open = await folder(ws, 'notes', 'open');
  const closed = await folder(ws, 'vault', 'restricted');
  const elsewhere = await folder(other, 'notes', 'open');
  const add = async (
    key: string,
    workspaceId: string,
    nodeId: string | null,
    owner: Name | null,
    text: string,
  ) => {
    const ownerId = owner ? who[owner] : null;
    const [row] = await seed`
      with m as (
        insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                              author_principal_id, dedupe_key)
        values (${workspaceId}, ${nodeId}, ${ownerId}, '\\x00'::bytea, 'accepted', ${who.admin}, ${key})
        returning id)
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
      select ${workspaceId}, 'memory', m.id, ${nodeId}, ${ownerId}, 0, '\\x00'::bytea,
             to_tsvector('english', ${text})
        from m
      returning id`;
    chunk[key] = row?.id;
  };
  await add('open', ws, open, null, 'renewal pricing for the spring');
  await add('open-other-words', ws, open, null, 'holiday rota');
  await add('closed', ws, closed, null, 'renewal terms nobody outside should find');
  await add('private-a', ws, null, 'a', 'my own renewal notes');
  await add('elsewhere', other, elsewhere, null, 'renewal in the other workspace');
});
afterAll(async () => {
  await database?.drop();
});

describe('chunks_matching', () => {
  it("gives the current workspace's matching chunks, never another workspace's", async () => {
    const ids = (name: Name, workspace = ws) =>
      as(
        name,
        async (sql) =>
          named((await sql`select id from ${matching(sql, 'renew')}`).map((row) => row.id)),
        workspace,
      );
    // Its own ids, before any join: never one of a chunk the caller may not read.
    expect(await ids('admin')).toEqual(['closed', 'open']);
    expect(await ids('a')).toEqual(['open', 'private-a']);
    expect(await ids('v')).toEqual(['open']);
    expect(await ids('out')).toEqual([]);
    expect(await ids('admin', other)).toEqual(['elsewhere']);
    // With no workspace set it answers nothing at all.
    await expect(
      app.begin(async (sql) => sql`select id from ${matching(sql, 'renew')}`),
    ).rejects.toThrow('app.workspace_id is not set');
  });

  it('joined back to chunks, gives each caller the rows the policy gave before', async () => {
    for (const name of NAMES) {
      for (const query of ['renew', 'renew | price', 'holiday', 'nothing']) {
        const [before, now] = await as(name, async (sql) => [
          (await sql`select id from chunks where search @@ ${query}::tsquery`).map((r) => r.id),
          (
            await sql`
              select c.id from ${matching(sql, query)}
              join chunks c on c.id = hit.id`
          ).map((r) => r.id),
        ]);
        expect(named(now), `${name} ${query}`).toEqual(named(before));
      }
    }
  });

  it('shows no caller a chunk they may not read', async () => {
    const found = (name: Name) =>
      as(name, async (sql) =>
        named(
          (
            await sql`
              select c.id from ${matching(sql, 'renew')}
              join chunks c on c.id = hit.id`
          ).map((row) => row.id),
        ),
      );
    expect(await found('v')).toEqual(['open']); // not the restricted folder's, not a's own
    expect(await found('a')).toEqual(['open', 'private-a']);
    expect(await found('admin')).toEqual(['closed', 'open']); // not a's private chunk
    expect(await found('out')).toEqual([]); // not a member
  });
});
