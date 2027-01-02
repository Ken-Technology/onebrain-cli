// packages/db/sql/437-readable-version-bump.sql (DEV-35560): a file's new version sets nothing the
// readable set is made of, so it no longer marks its transaction (342-readable-after-write.sql), and
// the statements behind it read the kept set. Every other change to nodes marks as before. The
// changes run in REPEATABLE READ, where the snapshot never changes: a set kept there past a change
// it should have followed would come back every time, and one computed there was computed because
// of the mark and for no other reason.
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws = '';
let owner = ''; // an admin of the workspace: owns the nodes, and writes the file
let viewer = '';
const node: Record<string, string> = {};
const at = (path: string) => node[path] ?? 'missing node';

const READABLE = ['notes', 'notes/team.md'];
/** The columns of nodes an update may set without a mark: the set reads neither. */
const UNREAD = ['current_version', 'updated_at'];
/** What readable_node_ids_now reads of a node. */
const DECIDING = [
  'id',
  'workspace_id',
  'deleted_at',
  'access',
  'ancestors',
  'visibility',
  'owner_principal_id',
];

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
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('ops', true);
  await addNode('ops/runbook.md');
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

const settings = (sql: postgres.TransactionSql, who = viewer) =>
  sql`select set_config('app.workspace_id', ${ws}, true),
             set_config('app.principal_id', ${who}, true),
             set_config('app.acts_as', ${who}, true)`;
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
const marked = async (sql: postgres.TransactionSql) =>
  (await sql`select current_setting('app.readable_written', true) as mark`)[0]?.mark === 'on';
/** fn in REPEATABLE READ on `on`, with the caller's settings, then undone. */
async function undone(
  fn: (sql: postgres.TransactionSql) => Promise<void>,
  on = seed,
  who = viewer,
) {
  const done = new Error('undone');
  await expect(
    on.begin('isolation level repeatable read', async (sql) => {
      await settings(sql, who);
      await fn(sql);
      throw done;
    }),
  ).rejects.toBe(done);
}

describe("a file's new version and the readable set", () => {
  it('leaves the kept set kept: the statements behind it compute nothing', async () => {
    await undone(async (sql) => {
      await sql`select pg_current_xact_id()`; // the transaction has an id, as after any write
      expect(await kept(sql)).toEqual(READABLE); // computed, and kept
      await computed(sql);
      await sql`update nodes set current_version = 2, updated_at = now() where id = ${at('notes/team.md')}`;
      expect(await marked(sql)).toBe(false);
      expect(await kept(sql)).toEqual(READABLE);
      expect(await kept(sql)).toEqual(READABLE);
      // With 342's trigger alone: 2, one for each time the set is asked for.
      expect(await computed(sql)).toBe(0);
    });
  });

  it('costs a writer one computation for the whole write, through the policies', async () => {
    // As files/put.ts writes a version, as the API's role: the file locked, the version, the node's
    // new version with its row back, then what the answer reads about the file.
    await undone(
      async (sql) => {
        const file = at('notes/team.md');
        await computed(sql);
        const [locked] = await sql`select current_version from nodes where id = ${file} for update`;
        expect(locked?.current_version).toBe(1);
        await sql`
          insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
          values (${ws}, ${file}, 2, '\\x00'::bytea, 'h2', 'edit', ${owner}, 'rest', 1)`;
        const [bumped] = await sql`
          update nodes set current_version = 2, updated_at = now() where id = ${file} returning path, current_version`;
        expect(bumped).toEqual({ path: 'notes/team.md', current_version: 2 });
        const [named] = await sql`select name, path from nodes where id = ${file}`;
        expect(named).toEqual({ name: 'team.md', path: 'notes/team.md' });
        const above = await sql`
          select s.path from nodes f join nodes s on s.workspace_id = f.workspace_id and s.id = any(f.ancestors)
           where f.id = ${file}`;
        expect(above.map((row) => row.path)).toEqual(['notes']);
        const [versions] =
          await sql`select count(*)::int as n from file_versions where node_id = ${file}`;
        expect(versions?.n).toBe(2);
        // With 342's trigger alone: 12. The first statement computes and keeps; the update marks, and
        // from then on its own policies and those of the three reads behind it compute at every ask.
        // putFile itself: domain/test/files/put-readable-once.test.ts.
        expect(await computed(sql)).toBe(1);
      },
      app,
      owner,
    );
  });

  it('marks for every other column an update sets, whatever value it sets', async () => {
    const columns = (
      await seed`
        select attname::text as name from pg_attribute
         where attrelid = 'public.nodes'::regclass and attnum > 0 and not attisdropped order by attnum`
    ).map((row) => row.name as string);
    // A column added to nodes is in neither list: decide whether the set reads it, then name it in
    // 437's nodes_readable_changed (it marks) or in UNREAD here and in 437's comment (it does not).
    const [trigger] = await seed`
      select array(select a.attname::text from unnest(t.tgattr::int2[]) as k
                     join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = k order by a.attnum) as names
        from pg_trigger t where t.tgrelid = 'public.nodes'::regclass and t.tgname = 'nodes_readable_changed'`;
    expect(trigger?.names).toEqual(columns.filter((name) => !UNREAD.includes(name)));
    for (const name of DECIDING) expect(trigger?.names, name).toContain(name);
    // And the trigger that ends a request's keeping names the two that do not mark.
    const [version] = await seed`
      select array(select a.attname::text from unnest(t.tgattr::int2[]) as k
                     join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = k order by a.attnum) as names
        from pg_trigger t where t.tgrelid = 'public.nodes'::regclass and t.tgname = 'nodes_readable_version'`;
    expect(version?.names).toEqual(UNREAD);

    for (const name of columns) {
      await undone(async (sql) => {
        await sql`select pg_current_xact_id()`;
        expect(await kept(sql), name).toEqual(READABLE);
        await computed(sql);
        // Its own value: the statement names the column, and that is what marks.
        await sql.unsafe(`update nodes set ${name} = ${name} where id = '${at('notes/team.md')}'`);
        expect(await marked(sql), name).toBe(!UNREAD.includes(name));
        expect(await kept(sql), name).toEqual(READABLE);
        expect(await computed(sql), name).toBe(UNREAD.includes(name) ? 0 : 1);
      });
    }
  });

  it('follows a change to what the set is made of in the same statement as a new version', async () => {
    const changes: [string, string, string[]][] = [
      ['the folder is restricted', `access = 'restricted'`, []],
      ['the folder is deleted', 'deleted_at = now()', []],
    ];
    for (const [what, change, after] of changes) {
      await undone(async (sql) => {
        await sql`select pg_current_xact_id()`;
        expect(await kept(sql), what).toEqual(READABLE);
        await computed(sql);
        await sql.unsafe(
          `update nodes set current_version = 3, updated_at = now(), ${change} where id = '${at('notes')}'`,
        );
        expect(await kept(sql), what).toEqual(after);
        expect(await computed(sql), what).toBe(1);
      });
    }
  });

  it('still follows what another transaction commits after the new version', async () => {
    // READ COMMITTED, as the API runs: the next statement has a new snapshot, and the set of it.
    const other = database.connect('admin').$client;
    try {
      await seed.begin(async (sql) => {
        await settings(sql);
        expect(await kept(sql)).toEqual(READABLE);
        await sql`update nodes set current_version = 2, updated_at = now() where id = ${at('notes/team.md')}`;
        expect(await kept(sql)).toEqual(READABLE);
        await other`update nodes set access = 'restricted' where id = ${at('notes')}`;
        expect(await kept(sql)).toEqual([]);
        await other`update nodes set access = 'open' where id = ${at('notes')}`;
        expect(await kept(sql)).toEqual(READABLE);
        await sql`update nodes set current_version = 1 where id = ${at('notes/team.md')}`;
      });
    } finally {
      await other`update nodes set access = 'open' where id = ${at('notes')}`;
      await other.end();
    }
  });

  it('ends the keeping of a request that keeps its set to its end, from the new version on', async () => {
    // app.readable_per_request (255-stier-latency.sql): one set for the whole transaction. With 342's
    // trigger a new version marked such a transaction, so its next statements followed what others
    // committed. They still do: the setting goes off, and the set is kept by snapshot from there.
    const perRequest = async (sql: postgres.TransactionSql) =>
      (await sql`select current_setting('app.readable_per_request', true) as value`)[0]?.value;
    const other = database.connect('admin').$client;
    try {
      await seed.begin(async (sql) => {
        await settings(sql);
        await sql`select set_config('app.readable_per_request', 'on', true)`;
        expect(await kept(sql)).toEqual(READABLE);
        // Kept for the request: what another transaction commits does not count yet.
        await other`update nodes set access = 'restricted' where id = ${at('notes')}`;
        expect(await kept(sql)).toEqual(READABLE);
        await other`update nodes set access = 'open' where id = ${at('notes')}`;
        await sql`update nodes set current_version = 2, updated_at = now() where id = ${at('notes/team.md')}`;
        expect(await perRequest(sql)).toBe('off');
        expect(await marked(sql)).toBe(false);
        await other`update nodes set access = 'restricted' where id = ${at('notes')}`;
        expect(await kept(sql)).toEqual([]);
        await other`update nodes set access = 'open' where id = ${at('notes')}`;
        expect(await kept(sql)).toEqual(READABLE);
        await sql`update nodes set current_version = 1 where id = ${at('notes/team.md')}`;
      });
      // Either of the two columns alone ends it, and a request that did not ask for it is left alone.
      for (const column of UNREAD) {
        await undone(async (sql) => {
          await sql`select set_config('app.readable_per_request', 'on', true)`;
          await sql.unsafe(
            `update nodes set ${column} = ${column} where id = '${at('notes/team.md')}'`,
          );
          expect(await perRequest(sql), column).toBe('off');
        });
      }
      await undone(async (sql) => {
        await sql`update nodes set current_version = 2 where id = ${at('notes/team.md')}`;
        expect((await perRequest(sql)) ?? '').toBe('');
      });
    } finally {
      await other`update nodes set access = 'open' where id = ${at('notes')}`;
      await other.end();
    }
  });

  it('marks when a row trigger changes what the set is made of behind a new version', async () => {
    // No trigger of ours rewrites a node's row. One that did would change the set in a statement
    // that names only current_version: the row's own columns say so (nodes_readable_row), each of
    // the seven the set reads.
    const [row] = await seed`
      select pg_get_triggerdef(oid) as def from pg_trigger
       where tgrelid = 'public.nodes'::regclass and tgname = 'nodes_readable_row'`;
    for (const name of DECIDING) {
      expect(row?.def, name).toContain(`old.${name}`);
      expect(row?.def, name).toContain(`new.${name}`);
    }
    await seed.unsafe(`
      create function test_rewrite_on_version() returns trigger language plpgsql as $$
      begin
        if new.current_version = 99 then
          case current_setting('test.rewrite', true)
            when 'access' then new.access := 'restricted';
            when 'deleted_at' then new.deleted_at := now();
            when 'ancestors' then new.ancestors := '{}';
            when 'owner_principal_id' then new.owner_principal_id := '${viewer}';
            else null;
          end case;
        end if;
        return new;
      end $$;
      create trigger test_rewrite_on_version before update on nodes
        for each row execute function test_rewrite_on_version()`);
    // The node the statement updates, the column the trigger rewrites, and what the viewer reads then.
    const rewrites: [string, string, string[] | null][] = [
      ['notes', 'access', []],
      ['notes', 'deleted_at', []],
      ['notes/team.md', 'ancestors', null],
      ['notes/team.md', 'owner_principal_id', READABLE],
    ];
    try {
      for (const [path, column, after] of rewrites) {
        await undone(async (sql) => {
          await sql`select pg_current_xact_id(), set_config('test.rewrite', ${column}, true)`;
          expect(await kept(sql), column).toEqual(READABLE);
          await computed(sql);
          await sql`update nodes set current_version = 99 where id = ${at(path)}`;
          expect(await marked(sql), column).toBe(true);
          const now = await kept(sql);
          if (after) expect(now, column).toEqual(after);
          expect(await computed(sql), column).toBe(1);
        });
        // The same trigger, and a version it leaves alone: no mark.
        await undone(async (sql) => {
          await sql`select pg_current_xact_id(), set_config('test.rewrite', ${column}, true)`;
          expect(await kept(sql), column).toEqual(READABLE);
          await sql`update nodes set current_version = 5 where id = ${at(path)}`;
          expect(await marked(sql), column).toBe(false);
        });
      }
    } finally {
      await seed.unsafe(`
        drop trigger test_rewrite_on_version on nodes;
        drop function test_rewrite_on_version()`);
    }
  });

  it('marks for an insert, a delete and a truncate as before', async () => {
    const writes: [string, (sql: postgres.TransactionSql) => Promise<unknown>][] = [
      [
        'insert',
        (sql) => sql`
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
          values (${ws}, ${at('notes')}, 'file', 'new.md', 'notes/new.md', ${`{${at('notes')}}`}::uuid[], ${owner}, 'workspace')`,
      ],
      ['delete', (sql) => sql`delete from nodes where id = ${at('ops/runbook.md')}`],
      ['truncate', (sql) => sql`truncate nodes cascade`],
      // A statement that finds no row marks too: the trigger is the statement's.
      ['delete of no row', (sql) => sql`delete from nodes where id = ${ws}`],
      ['update of no row', (sql) => sql`update nodes set access = 'open' where id = ${ws}`],
    ];
    for (const [what, write] of writes) {
      await undone(async (sql) => {
        await write(sql);
        expect(await marked(sql), what).toBe(true);
      });
    }
  });
});
