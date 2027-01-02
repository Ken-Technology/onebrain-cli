// DEV-35179, packages/db/sql/442-readable-new-nodes.sql: a new file or folder ends nobody's kept set.
// Its id is noted, and the next statement of each caller looks at that one node. Here: who reads the new
// node is what the rule says, for each kind of caller; a node that changes more than itself still ends
// every set; and the list of notes stays short. Every kept set below is compared with the one worked
// out in the same transaction. Random orders of all of it: readable-differential.test.ts.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Sql, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Db; // onebrain_app
let ws = '';
let other = ''; // another workspace
const who: Record<string, Caller> = {};
const node: Record<string, string> = {};
const at = (path: string) => node[path] ?? 'missing node';
type Any = Sql | postgres.TransactionSql;

type New = { access?: string; deleted?: boolean; owner?: string; workspace?: string };
/** A node made by a statement of its own; a path that ends in .md is a file. */
async function make(path: string, how: New = {}, tx: Any = seed): Promise<string> {
  const parts = path.split('/');
  const above = parts.slice(0, -1).map((_, i) => at(parts.slice(0, i + 1).join('/')));
  const file = path.endsWith('.md');
  const [row] = await tx`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy, current_version, deleted_at)
    values (${how.workspace ?? ws}, ${above.at(-1) ?? null}, ${file ? 'file' : 'folder'}, ${parts.at(-1) as string},
            ${how.owner ? `me/${path}` : path}, ${`{${above.join(',')}}`}::uuid[],
            ${who[how.owner ?? 'admin']?.principalId as string}, ${how.owner ? 'private' : 'workspace'},
            ${file ? null : (how.access ?? 'open')}, ${file ? null : 'inherit'}, ${file ? 1 : null},
            case when ${how.deleted ?? false} then now() end)
    returning id`;
  node[path] = row?.id;
  return row?.id;
}
/** `count` files made by one statement. */
const makeMany = (count: number, tx: Any = seed) => tx`
  insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
  select ${ws}, ${at('notes')}, 'file', n, 'notes/' || n, array[${at('notes')}::uuid],
         ${who.admin?.principalId as string}, 'workspace', 1
    from (select gen_random_uuid() || '.md' as n from generate_series(1, ${count})) f`;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app');
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const space = async (slug: string) =>
    (
      await seed`
        insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id as string;
  ws = await space('kenso');
  other = await space('other');
  const add = async (name: string, role: Caller['role'], workspace = ws, kind = 'user') => {
    const [row] = await seed`
      insert into principals (kind, email, display_name, workspace_id, owner_kind)
      values (${kind}, ${kind === 'user' ? `${name}@test` : null}, ${name},
              ${kind === 'user' ? null : workspace}, ${kind === 'user' ? null : 'workspace'})
      returning id`;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${workspace}, ${row?.id}, ${role})`;
    }
    who[name] = {
      principalId: row?.id,
      kind: kind as Caller['kind'],
      displayName: name,
      email: null,
      workspaceId: workspace,
      workspaceSlug: 'kenso',
      role,
      ownerPrincipalId: null,
      actsAs: row?.id,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      requestId: randomUUID(),
    };
  };
  await add('admin', 'admin');
  await add('editor', 'editor');
  await add('member', 'viewer'); // in the group that has a grant on deals
  await add('agent', null, ws, 'agent'); // reads what it was granted: ops
  await add('stranger', null); // a person who is in no workspace
  await add('neighbour', 'admin', other);
  await make('notes');
  await make('ops', { access: 'restricted' });
  await make('deals', { access: 'restricted' });
  await make('gone', { deleted: true });
  await make('elsewhere', { workspace: other });
  const [group] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${group?.id}, ${who.member?.principalId as string})`;
  for (const [path, kind, id] of [
    ['ops', 'principal', who.agent?.principalId],
    ['deals', 'group', group?.id],
  ]) {
    await seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${ws}, ${at(path)}, ${kind}, ${id}, 'view')`;
  }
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

const CALLERS = ['admin', 'editor', 'member', 'agent', 'stranger', 'neighbour'];
/** The set a caller gets in a transaction of their own, and how often it was worked out for that. */
async function set(name: string) {
  return withPrincipal(app, who[name] as Caller, async (tx) => {
    const ask = async () =>
      (
        await tx.execute<{ ids: string[]; n: number }>(sql`
          select to_json(readable_node_ids()) as ids,
                 coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`)
      )[0] as { ids: string[]; n: number };
    await tx.execute(sql`select readable_node_ids() is null`);
    const { ids, n } = await ask();
    // What it must be: the same transaction, worked out.
    await tx.execute(sql`select set_config('app.readable_written', 'on', true)`);
    expect(ids, name).toEqual((await ask()).ids);
    return { ids, computed: n };
  });
}
/** Every caller's set, each compared with the truth: who has `id` in theirs, and who had it worked out. */
async function sets(id = '') {
  const has: string[] = [];
  const computed: string[] = [];
  for (const name of CALLERS) {
    const one = await set(name);
    if (one.ids.includes(id)) has.push(name);
    if (one.computed > 0) computed.push(name);
  }
  return { has, computed };
}
const notes = async () => (await seed`select seq from access_new_nodes`).length;
const changes = async () =>
  String((await seed`select max(seq) as seq from access_changes`)[0]?.seq);

// Every test starts from a change to access, so with no note, and with every caller's set kept.
beforeEach(async () => {
  await seed`delete from grants where false`; // the trigger fires for the statement, not for its rows
  await sets();
  expect([await notes(), (await sets()).computed]).toEqual([0, []]);
});

describe('a new node that changes nothing but itself', () => {
  it.each<[string, () => Promise<string>, string[]]>([
    ['a file in an open folder', () => make('notes/a.md'), ['admin', 'editor', 'member']],
    ['a folder at the top', () => make('fresh'), ['admin', 'editor', 'member']],
    [
      'a file below a folder that the agent was granted',
      () => make('ops/a.md'),
      ['admin', 'agent'],
    ],
    ['a folder below one that a group was granted', () => make('deals/in'), ['admin', 'member']],
    ['a file below a deleted folder', () => make('gone/a.md'), []],
    ["a person's private file", () => make('own.md', { owner: 'editor' }), ['editor']],
    [
      'a file of another workspace',
      () => make('elsewhere/a.md', { workspace: other }),
      ['neighbour'],
    ],
  ])(
    '%s: whoever may read it does at once, and no set is worked out again',
    async (_, made, readers) => {
      const before = await changes();
      const id = await made();
      expect(await sets(id)).toEqual({ has: readers, computed: [] });
      expect([await notes(), await changes()]).toEqual([1, before]);
    },
  );

  it('is in the sets once its transaction commits, not before, and never when it is rolled back', async () => {
    const BACK = new Error('rolled back on purpose');
    let id = '';
    await seed.begin(async (tx) => {
      id = await make('notes/late.md', {}, tx);
      expect(await sets(id)).toEqual({ has: [], computed: [] });
    });
    expect(await sets(id)).toEqual({ has: ['admin', 'editor', 'member'], computed: [] });
    await seed
      .begin(async (tx) => {
        id = await make('notes/never.md', {}, tx);
        throw BACK;
      })
      .catch((error) => expect(error).toBe(BACK));
    await seed.begin(async (tx) => {
      await tx
        .savepoint(async (part) => {
          await make('notes/undone.md', {}, part);
          throw BACK;
        })
        .catch((error) => expect(error).toBe(BACK));
      await tx`select pg_current_xact_id()`;
    });
    expect(await sets(id)).toEqual({ has: [], computed: [] });
    expect(await notes()).toBe(1);
  });

  it('shows in the next statement of a transaction that is under way, whoever made it', async () => {
    await withPrincipal(app, who.editor as Caller, async (tx) => {
      const count = async () =>
        (
          await tx.execute<{ n: number; computed: string }>(sql`
            select count(*)::int as n, coalesce(current_setting('test.computed', true), '') as computed from nodes`)
        )[0];
      const first = await count();
      expect(first?.computed).toBe('');
      await make('notes/beside.md');
      expect(await count()).toEqual({ n: (first?.n ?? 0) + 1, computed: '' });
      // A transaction that writes nodes itself works its set out at each statement, as ever (342).
      await tx.execute(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
        values (${ws}, ${at('notes')}, 'file', 'own-write.md', 'notes/own-write.md', array[${at('notes')}::uuid],
                ${who.editor?.principalId}, 'workspace', 1)`);
      expect((await count())?.n).toBe((first?.n ?? 0) + 2);
    });
    // Its own write is one more note for everybody.
    expect([await notes(), (await sets()).computed]).toEqual([2, []]);
  });
});

describe('a new node that changes more than itself ends every set', () => {
  const EVERYBODY = CALLERS;
  it.each<[string, () => Promise<unknown>]>([
    ['a restricted folder', () => make('shut', { access: 'restricted' })],
    ['a deleted file', () => make('notes/dead.md', { deleted: true })],
    ['65 files in one statement', () => makeMany(65)],
    [
      'a file with a grant on it',
      () =>
        seed.begin(async (tx) => {
          const id = await make('ops/given.md', {}, tx);
          await tx`
            insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
            values (${ws}, ${id}, 'principal', ${who.editor?.principalId as string}, 'view')`;
        }),
    ],
    [
      'a file that is deleted again',
      async () => {
        const id = await make('notes/short.md');
        expect((await sets(id)).has).toContain('editor');
        await seed`update nodes set deleted_at = now() where id = ${id}`;
      },
    ],
    [
      'a folder that is closed right after it was made, with a file in it',
      () =>
        seed.begin(async (tx) => {
          const id = await make('closing', {}, tx);
          await make('closing/in.md', {}, tx);
          await tx`update nodes set access = 'restricted' where id = ${id}`;
        }),
    ],
  ])('%s', async (_, made) => {
    const before = await changes();
    await made();
    expect((await sets()).computed).toEqual(EVERYBODY);
    // The notes go with the row that ends every set, and never without one.
    expect(await notes()).toBe(0);
    expect(Number(await changes())).toBeGreaterThan(Number(before));
  });
});

describe('the list of notes stays short', () => {
  it('64 files in one statement are one note, and more than 100 unseen are not looked at one by one', async () => {
    await makeMany(64);
    expect([await notes(), (await sets()).computed]).toEqual([1, []]);
    await makeMany(50);
    await makeMany(51);
    expect([await notes(), (await sets()).computed]).toEqual([3, CALLERS]);
    expect((await sets()).computed).toEqual([]);
  });

  it('a set that had many looked at is kept with them, so the next statement looks at none of them again', async () => {
    const kept = async () =>
      (
        await seed`
          select k.name from readable_kept k where k.caller like ${`%${who.editor?.principalId}%`} order by id desc limit 1`
      )[0]?.name as string;
    const before = await kept();
    await makeMany(24);
    await set('editor');
    expect(await kept()).toBe(before);
    await makeMany(1);
    expect((await set('editor')).computed).toBe(0);
    const [{ seqs } = { seqs: '' }] =
      await seed`select string_agg(seq::text, ',' order by seq) as seqs from access_new_nodes`;
    expect(await kept()).toBe(`${before.split(' new ')[0]} new ${seqs}`);
  });

  it('the 129th note ends every set and starts the list anew', async () => {
    await seed.begin(async (tx) => {
      for (let i = 0; i < 128; i += 1) await makeMany(1, tx);
    });
    const before = await changes();
    expect(await notes()).toBe(128);
    await makeMany(1);
    expect([await notes(), (await sets()).computed]).toEqual([0, CALLERS]);
    expect(await changes()).not.toBe(before);
  });
});
