// packages/db/sql/342-readable-after-write.sql (DEV-17160): the readable set is kept after the
// transaction writes, until it writes nodes, grants, group_members or workspace_members; from then on
// every call computes. The changes below run in REPEATABLE READ, where the snapshot never changes,
// so a set kept past the transaction's own change would come back every time, not only on a quiet
// server.
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws = '';
let owner = ''; // an admin of the workspace: owns the nodes
let viewer = '';
let team = ''; // a group of the viewer's
const node: Record<string, string> = {};
const at = (path: string) => node[path] ?? 'missing node';

// What the viewer reads: notes by role, ops/runbook.md by a grant to them, deals by their group's.
const READABLE = ['deals', 'deals/one.md', 'notes', 'notes/team.md', 'ops/runbook.md'];

async function addNode(path: string, restricted = false) {
  const parts = path.split('/');
  const ancestors = parts.slice(0, -1).map((_, i) => at(parts.slice(0, i + 1).join('/')));
  const file = path.endsWith('.md');
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version)
    values (${ws}, ${ancestors.at(-1) ?? null}, ${file ? 'file' : 'folder'}, ${parts.at(-1) ?? path}, ${path},
            ${`{${ancestors.join(',')}}`}::uuid[], ${owner}, 'workspace', ${file ? null : restricted ? 'restricted' : 'open'},
            ${file ? null : 'inherit'}, ${file ? 1 : null})
    returning id`;
  node[path] = row?.id;
  if (file) {
    await seed`
      insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
      values (${ws}, ${row?.id}, 1, '\\x00'::bytea, 'h', 'create', ${owner}, 'rest', 1)`;
  }
}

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
  owner = await person('admin', 'admin');
  viewer = await person('v', 'viewer');
  const [group] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`;
  team = group?.id;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${viewer})`;
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('ops', true);
  await addNode('ops/runbook.md');
  await addNode('deals', true);
  await addNode('deals/one.md');
  await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
             values (${ws}, ${at('ops/runbook.md')}, 'principal', ${viewer}, 'view'),
                    (${ws}, ${at('deals')}, 'group', ${team}, 'view')`;
  // Every computation of the set counts itself in test.computed, for the transaction.
  await seed`alter function readable_node_ids_now() rename to readable_node_ids_counted`;
  await seed.unsafe(`
    create function readable_node_ids_now() returns uuid[]
    language plpgsql stable security definer set search_path = public, pg_temp as $$
    begin
      perform set_config('test.computed',
        (coalesce(nullif(current_setting('test.computed', true), ''), '0')::int + 1)::text, true);
      return readable_node_ids_counted();
    end $$`);
  await seed`alter function readable_node_ids_now() owner to onebrain_owner`;
  await seed`revoke execute on function readable_node_ids_now() from public`;
});
afterAll(() => database?.drop());

const settings = (sql: postgres.TransactionSql) =>
  sql`select set_config('app.workspace_id', ${ws}, true),
             set_config('app.principal_id', ${viewer}, true),
             set_config('app.acts_as', ${viewer}, true)`;
/** The computations since the last call. */
async function computed(sql: postgres.TransactionSql): Promise<number> {
  const [row] = await sql`
    select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n,
           set_config('test.computed', '0', true)`;
  return row?.n as number;
}
/** The paths of the set readable_node_ids gives the viewer now, asked for once. */
async function kept(sql: postgres.TransactionSql): Promise<string[]> {
  const rows = await sql`
    select n.path from nodes n where n.id = any ((select readable_node_ids())::uuid[])`;
  return rows.map((row) => row.path as string).sort();
}
/**
 * fn as the admin connection acting as the viewer, in REPEATABLE READ, then undone. The admin
 * writes past every policy and asks for the set directly: the set is kept the same for any role.
 */
async function undone(fn: (sql: postgres.TransactionSql) => Promise<void>, perRequest = false) {
  const done = new Error('undone');
  await expect(
    seed.begin('isolation level repeatable read', async (sql) => {
      await settings(sql);
      if (perRequest) await sql`select set_config('app.readable_per_request', 'on', true)`;
      await fn(sql);
      throw done;
    }),
  ).rejects.toBe(done);
}

describe('the readable set after the transaction writes', () => {
  it('is computed once for a statement, not once for each policy, after a write elsewhere', async () => {
    const memory = randomUUID();
    await app.begin(async (sql) => {
      await settings(sql);
      // A memory of the viewer's own, then read back with the nodes and versions: three policies.
      await sql`
        insert into memories (id, workspace_id, owner_principal_id, text_enc, author_principal_id, dedupe_key)
        values (${memory}, ${ws}, ${viewer}, '\\x00'::bytea, ${viewer}, ${memory})`;
      await sql`select set_config('app.readable_sorted_key', '', true)`; // the next call computes
      await computed(sql);
      const [row] = await sql`
        select (select count(*)::int from memories where id = ${memory}) as memories,
               (select count(*)::int from nodes) as nodes,
               (select count(*)::int from file_versions) as versions`;
      expect(row).toEqual({ memories: 1, nodes: READABLE.length, versions: 3 });
      expect(await computed(sql)).toBe(1);
    });
  });

  it("follows the transaction's own change to any of the four tables", async () => {
    const without = (...paths: string[]) => READABLE.filter((path) => !paths.includes(path));
    const changes: [string, (sql: postgres.TransactionSql) => Promise<unknown>, string[]][] = [
      [
        'a grant taken back',
        (sql) => sql`delete from grants where node_id = ${at('ops/runbook.md')}`,
        without('ops/runbook.md'),
      ],
      [
        'a grant given',
        (sql) => sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
                     values (${ws}, ${at('ops')}, 'principal', ${viewer}, 'view')`,
        [...READABLE, 'ops'].sort(),
      ],
      [
        'the viewer leaves the group',
        (sql) => sql`delete from group_members where principal_id = ${viewer}`,
        without('deals', 'deals/one.md'),
      ],
      [
        'the group is deleted, and its members with it',
        (sql) => sql`delete from groups where id = ${team}`,
        without('deals', 'deals/one.md'),
      ],
      [
        'the group members are truncated',
        (sql) => sql`truncate group_members`,
        without('deals', 'deals/one.md'),
      ],
      [
        'the viewer leaves the workspace',
        (sql) =>
          sql`delete from workspace_members where workspace_id = ${ws} and principal_id = ${viewer}`,
        without('notes', 'notes/team.md'),
      ],
      [
        'the viewer becomes an admin',
        (sql) =>
          sql`update workspace_members set role = 'admin' where workspace_id = ${ws} and principal_id = ${viewer}`,
        [...READABLE, 'ops'].sort(),
      ],
      [
        'a folder is restricted',
        (sql) => sql`update nodes set access = 'restricted' where id = ${at('notes')}`,
        without('notes', 'notes/team.md'),
      ],
      [
        'a folder is deleted',
        (sql) => sql`update nodes set deleted_at = now() where id = ${at('notes')}`,
        without('notes', 'notes/team.md'),
      ],
      [
        'a file is made',
        (sql) => sql`
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
          values (${ws}, ${at('notes')}, 'file', 'new.md', 'notes/new.md', ${`{${at('notes')}}`}::uuid[], ${owner}, 'workspace')`,
        [...READABLE, 'notes/new.md'].sort(),
      ],
      [
        'a file is removed for good',
        (sql) => sql`delete from nodes where id = ${at('notes/team.md')}`,
        without('notes/team.md'),
      ],
    ];
    for (const [what, change, after] of changes) {
      await undone(async (sql) => {
        await sql`select pg_current_xact_id()`; // the transaction has an id, as after any write
        expect(await kept(sql), what).toEqual(READABLE); // computed, and kept
        expect(await kept(sql), what).toEqual(READABLE);
        await computed(sql);
        await change(sql);
        expect(await kept(sql), what).toEqual(after);
        expect(await computed(sql), what).toBe(1);
      });
    }
  });

  it('keeps the set for the request until the request changes access itself', async () => {
    await undone(async (sql) => {
      await sql`select pg_current_xact_id()`;
      expect(await kept(sql)).toEqual(READABLE);
      await sql`delete from grants where node_id = ${at('ops/runbook.md')}`;
      expect(await kept(sql)).toEqual(READABLE.filter((path) => path !== 'ops/runbook.md'));
    }, true);
  });

  it('keeps it again after a rollback to a savepoint undoes the change', async () => {
    await undone(async (sql) => {
      await sql`select pg_current_xact_id()`;
      expect(await kept(sql)).toEqual(READABLE);
      const back = new Error('back to the savepoint');
      await expect(
        sql.savepoint(async (inner) => {
          await inner`delete from grants where node_id = ${at('ops/runbook.md')}`;
          expect(await kept(inner)).not.toContain('ops/runbook.md');
          throw back;
        }),
      ).rejects.toBe(back);
      await computed(sql);
      expect(await kept(sql)).toEqual(READABLE);
      expect(await computed(sql)).toBe(0); // the set kept before the savepoint
    });
  });
});
