// DEV-35179, packages/db/sql/442-readable-new-nodes.sql: on a server with 20,000 nodes a kept set lives
// through more new files, up to 512 notes and 250 nodes a caller has not seen, as working it out takes
// longer there. Here: right under and right over each limit every caller has the set that is worked out
// in the same transaction, and a memory that an access rule hides stays hidden on both sides. The limits
// of a smaller server, and what else ends a set: readable-new-nodes.test.ts.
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
let rule = ''; // an active access rule that admits the admin alone
const who: Record<string, Caller> = {};
const top: Record<string, string> = {};
const id = (name: string) => who[name]?.principalId as string;
type Any = Sql | postgres.TransactionSql;

/** `count` nodes below a top folder, made by one statement; answers their ids. */
const make = async (below: string, count: number, tx: Any = seed, kind = 'file') =>
  (
    await tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility,
                         access, write_policy, current_version)
      select ${ws}, ${top[below] as string}, ${kind}, n, ${`${below}/`} || n, array[${top[below] as string}::uuid],
             ${id('admin')}, 'workspace', case when ${kind} = 'folder' then 'open' end,
             case when ${kind} = 'folder' then 'inherit' end, case when ${kind} = 'file' then 1 end
        from (select gen_random_uuid()::text as n from generate_series(1, ${count})) f
      returning id`
  ).map((row) => row.id as string);
/** `count` new files in a folder everybody reads, no more in a statement than one note holds. */
async function many(count: number) {
  for (let left = count; left > 0; left -= 64) await make('notes', Math.min(left, 64));
}
/** A new folder there with a memory in it that the rule hides and one that it does not. */
async function folderWithMemories(below: string) {
  const [folder] = await make(below, 1, seed, 'folder');
  const memory = async (keys: string | null) =>
    (
      await seed`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, access_keys)
        values (${ws}, ${folder as string}, '\\x00', ${id('admin')}, ${randomUUID()}, ${keys}::uuid[]) returning id`
    )[0]?.id as string;
  return { folder: folder as string, hidden: await memory(`{${rule}}`), open: await memory('{}') };
}

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app');
  const one = async (query: PromiseLike<postgres.RowList<postgres.Row[]>>) =>
    (await query)[0]?.id as string;
  const org = await one(
    seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`,
  );
  ws = await one(
    seed`insert into workspaces (organization_id, name, slug) values (${org}, 'kenso', 'kenso') returning id`,
  );
  for (const [name, role] of [
    ['admin', 'admin'],
    ['viewer', 'viewer'], // in the group that has a grant on deals
    ['agent', null], // reads what it was granted: ops
  ] as const) {
    const kind = role ? 'user' : 'agent';
    const principal = await one(seed`
      insert into principals (kind, email, display_name, workspace_id, owner_kind)
      values (${kind}, ${role ? `${name}@test` : null}, ${name}, ${role ? null : ws}, ${role ? null : 'workspace'})
      returning id`);
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${principal}, ${role})`;
    }
    who[name] = {
      principalId: principal,
      kind,
      displayName: name,
      email: null,
      workspaceId: ws,
      workspaceSlug: 'kenso',
      role,
      ownerPrincipalId: null,
      actsAs: principal,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      requestId: randomUUID(),
    };
  }
  for (const [name, access] of [
    ['notes', 'open'],
    ['ops', 'restricted'],
    ['deals', 'restricted'],
    ['shut', 'restricted'],
  ] as const) {
    top[name] = await one(seed`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${ws}, 'folder', ${name}, ${name}, '{}', ${id('admin')}, 'workspace', ${access}, 'inherit') returning id`);
  }
  const team = await one(
    seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`,
  );
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${id('viewer')})`;
  await seed`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${ws}, ${top.ops as string}, 'principal', ${id('agent')}, 'view'),
           (${ws}, ${top.deals as string}, 'group', ${team}, 'view')`;
  rule = await one(seed`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${ws}, '\\x00', ${id('admin')}, 'active', ${`{${id('admin')}}`}::uuid[]) returning id`);
  await make('notes', 21_000);
  await seed`analyze nodes`; // the count the limits go by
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
}, 120_000);
afterAll(() => database?.drop());

/** Whether a caller's set was worked out for a request of theirs, which of `nodes` are in it, and which
 *  of `memories` they see. The set is compared with the one worked out in the same transaction. */
async function ask(name: string, nodes: string[] = [], memories: string[] = []) {
  return withPrincipal(app, who[name] as Caller, async (tx) => {
    const row = async <T>(query: ReturnType<typeof sql>) => (await tx.execute(query))[0] as T;
    const list = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
    const seen = await row<{ nodes: string[]; memories: string[] }>(sql`
      select array(select x from unnest(${list(nodes)}) x where x = any (readable_node_ids()))::text[] as nodes,
             array(select m.id from memories m where m.id = any (${list(memories)}))::text[] as memories`);
    const kept = await row<{ ids: string; n: number }>(sql`
      select readable_node_ids()::text as ids,
             coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`);
    await tx.execute(sql`select set_config('app.readable_written', 'on', true)`);
    const fresh = await row<{ ids: string }>(sql`select readable_node_ids()::text as ids`);
    // Not toEqual on 21,000 ids: its difference takes minutes to print.
    expect(kept.ids === fresh.ids, `${name}'s set is the one worked out`).toBe(true);
    return { computed: kept.n > 0, nodes: seen.nodes.sort(), memories: seen.memories.sort() };
  });
}
const notes = async () => (await seed`select seq from access_new_nodes`).length;

// Every test starts from a change to access, so with no note, and with every caller's set kept.
beforeEach(async () => {
  await seed`delete from grants where false`; // the trigger fires for the statement, not for its rows
  for (const name of Object.keys(who)) await ask(name);
  for (const name of Object.keys(who)) expect((await ask(name)).computed).toBe(false);
  expect(await notes()).toBe(0);
});

describe('new nodes a caller has not seen, on a server with 20,000 nodes', () => {
  it.each<[string, number, boolean]>([
    ['viewer', 24, false], // each put in its place
    ['viewer', 25, false], // the set sorted once
    ['viewer', 250, false],
    ['viewer', 251, true],
    ['agent', 250, false],
    ['agent', 251, true],
    // An admin's set is worked out so fast that the limit stays where it was.
    ['admin', 100, false],
    ['admin', 101, true],
  ])(
    '%s, %i of them: worked out again: %s, and the rule decides on each as ever',
    async (name, count, computed) => {
      const places = {
        notes: await folderWithMemories('notes'),
        ops: await folderWithMemories('ops'),
        deals: await folderWithMemories('deals'),
        shut: await folderWithMemories('shut'),
      };
      await many(count - 4);
      const all = Object.values(places);
      const reads =
        name === 'admin' ? all : name === 'viewer' ? [places.notes, places.deals] : [places.ops];
      expect(
        await ask(
          name,
          all.map((place) => place.folder),
          all.flatMap((place) => [place.hidden, place.open]),
        ),
      ).toEqual({
        computed,
        nodes: reads.map((place) => place.folder).sort(),
        memories: reads
          .flatMap((place) => (name === 'admin' ? [place.hidden, place.open] : [place.open]))
          .sort(),
      });
    },
  );

  it('a change to access after them counts at once, on either side of the limit', async () => {
    for (const count of [249, 250]) {
      const [file] = await make('ops', 1);
      await many(count);
      expect((await ask('agent', [file as string])).nodes).toEqual([file]);
      await seed.begin(async (tx) => {
        await tx`update grants set grantee_id = ${id('viewer')} where grantee_id = ${id('agent')}`;
      });
      expect(await ask('agent', [file as string])).toMatchObject({ computed: true, nodes: [] });
      expect((await ask('viewer', [file as string])).nodes).toEqual([file]);
      await seed`update grants set grantee_id = ${id('agent')} where grantee_id = ${id('viewer')}`;
      await ask('agent');
    }
  });

  it('512 notes end no set, and the 513th ends every one and starts the list anew', async () => {
    const add = (count: number) =>
      seed.begin(async (tx) => {
        for (let i = 0; i < count; i += 1) await make('notes', 1, tx);
      });
    for (const count of [200, 200, 112]) {
      await add(count);
      expect((await ask('viewer')).computed).toBe(false);
      expect((await ask('agent')).computed).toBe(false);
    }
    expect(await notes()).toBe(512);
    await add(1);
    expect(await notes()).toBe(0);
    for (const name of Object.keys(who)) expect((await ask(name)).computed).toBe(true);
  });
});
