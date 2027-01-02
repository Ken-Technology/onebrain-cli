// DEV-37796: seven more tables look a row's node up in the caller's sorted readable set, where their
// policies hashed the whole set for every statement (sql/102-readable-once.sql, 3.). What decides which
// rows a caller sees may not change with it. So one made-up tree, with folders closed, private, deleted
// and restored, is put in two databases: one as sql/ makes it, and one with the policies of before
// (support/readable-hashed.sql). Every kind of caller reads and writes the same in both.
import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Side = { database: TestDatabase; admin: Sql; app: Sql };
let now: Side;
let before: Side;

/** Ids and rows come from names, so both databases hold the same ones, in no order of the tree's. */
const TREE = `
  create function test_id(name text) returns uuid language sql immutable as $$ select md5(name)::uuid $$;

  insert into organizations (id, name, region) values (test_id('org'), 'Kenso', 'eu');
  insert into workspaces (id, organization_id, name, slug)
  select test_id(slug), test_id('org'), slug, slug from unnest(array['kenso', 'other']) slug;

  insert into principals (id, kind, email, display_name)
  select test_id(name), 'user', name || '@test', name
    from unnest(array['admin', 'editor', 'second', 'viewer', 'stranger', 'elsewhere']) name;
  insert into principals (id, kind, display_name, workspace_id, owner_kind, owner_principal_id)
  select test_id(name), 'agent', name, test_id('kenso'),
         case when owner is null then 'workspace' else 'user' end, test_id(owner)
    from (values ('editor agent', 'editor'), ('few grants', null), ('many grants', null),
                 ('no grant', null), ('loop', null)) as agents(name, owner);
  insert into workspace_members (workspace_id, principal_id, role)
  values (test_id('kenso'), test_id('admin'), 'admin'), (test_id('kenso'), test_id('editor'), 'editor'),
         (test_id('kenso'), test_id('second'), 'editor'), (test_id('kenso'), test_id('viewer'), 'viewer'),
         (test_id('other'), test_id('elsewhere'), 'admin'), (test_id('other'), test_id('editor'), 'viewer');
  insert into groups (id, workspace_id, name) values (test_id('team'), test_id('kenso'), 'team');
  insert into group_members (workspace_id, group_id, principal_id)
  values (test_id('kenso'), test_id('team'), test_id('second'));
  insert into loop_settings (workspace_id, agent_id) values (test_id('kenso'), test_id('loop'));

  -- 150 nodes in the workspace, up to seven deep, 25 in another workspace and three people's private
  -- folders. hashint4 is Postgres's own: the same tree every run.
  create table test_nodes as
  with recursive made as (
    select w.ws, i, w.ws || i as name,
           case when i % 5 in (0, 2) and i > 12 then 'file' when i % 11 = 3 then 'skill' else 'folder' end as kind,
           case when i > 6 then (select max(p) from generate_series(1, i - 1) p
                                  where not (p % 5 in (0, 2) and p > 12)
                                    and p <= 1 + (hashint4(i) & 1023) % (i - 1)) end as above
      from (values ('kenso', 150), ('other', 25)) as w(ws, many), generate_series(1, w.many) i),
  placed as (
    select ws, i, name, kind, null::text as above, '{}'::uuid[] as ancestors, name as path
      from made where above is null
    union all
    select m.ws, m.i, m.name, m.kind, p.name, p.ancestors || test_id(p.name), p.path || '/' || m.name
      from placed p join made m on m.ws = p.ws and m.above = p.i)
  select ws, name, kind, above, ancestors, path, 'workspace' as visibility, 'admin' as owner,
         kind = 'folder' and i % 7 = 1 as closed, i % 19 = 8 as gone, i % 23 = 5 as back
    from placed
  union all
  select 'kenso', who || part, case part when '' then 'folder' else 'file' end,
         case part when '' then null else who end,
         case part when '' then '{}'::uuid[] else array[test_id(who)] end,
         case part when '' then 'me' else 'me/notes.md' end, 'private', person, false, part = ' old', false
    from unnest(array['admin', 'editor', 'viewer']) person, lateral (select 'me ' || person) as me(who),
         unnest(array['', ' file']) part;

  insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                     visibility, access, write_policy, current_version, deleted_at)
  select test_id(name), test_id(ws), test_id(above), kind, regexp_replace(path, '^.*/', ''), path, ancestors,
         test_id(owner), visibility,
         case when kind = 'file' then null when closed then 'restricted' else 'open' end,
         case when kind <> 'file' then 'inherit' end, case when kind = 'file' then 1 end,
         case when gone or back then now() end
    from test_nodes order by cardinality(ancestors);
  update nodes set deleted_at = null where id in (select test_id(name) from test_nodes where back);

  -- Few grants to people, a group and an agent, on closed folders and on files in them; to one agent
  -- more than are compared with each node (FEW in 102).
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  select test_id('kenso'), test_id('kenso' || i), kind, test_id(who), role
    from (values ('principal', 'viewer', 'view', array[1, 8]), ('principal', 'viewer', 'edit', array[43]),
                 ('group', 'team', 'edit', array[64, 99]), ('principal', 'second', 'manage', array[5]),
                 ('principal', 'few grants', 'edit', array[29]), ('principal', 'few grants', 'view', array[5, 43]),
                 ('principal', 'many grants', 'view', array(select g from generate_series(2, 150, 2) g)))
           as given(kind, who, role, nodes), unnest(nodes) i;

  -- Two versions, an original and a use of every node, its facts for two in three, and a memory in it.
  insert into file_versions (id, workspace_id, node_id, version, body_enc, body_hash, change_kind,
                             author_principal_id, via, size_bytes)
  select test_id(name || ' v' || v), test_id(ws), test_id(name), v, '\\x00', 'h', 'edit', test_id('admin'), 'rest', 1
    from test_nodes, generate_series(1, 2) v;
  insert into file_blobs (id, workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
  select test_id(name || ' blob'), test_id(ws), test_id(name), 1, 'application/pdf', 1, 'h', name, test_id('admin')
    from test_nodes;
  insert into node_meta (node_id, workspace_id, updated_by)
  select test_id(name), test_id(ws), test_id('admin') from test_nodes where hashtext(name) % 3 <> 0;
  insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                        author_principal_id, dedupe_key)
  select test_id(name || ' memory'), test_id(ws), case when visibility = 'workspace' then test_id(name) end,
         case when visibility = 'private' then test_id(owner) end, '\\x00', 'accepted', test_id('admin'), name
    from test_nodes;
  insert into item_usage (workspace_id, item_kind, item_id)
  select test_id(ws), item, test_id(name || case item when 'memory' then ' memory' else '' end)
    from test_nodes, unnest(array['file', 'skill', 'memory']) item;
  -- Each node beside its own memory, and beside that of the node three places on.
  insert into memory_targets (id, workspace_id, memory_id, node_id, score)
  select test_id(n.name || m.name), test_id(n.ws), test_id(m.name || ' memory'), test_id(n.name), 1
    from (select *, row_number() over (partition by ws order by name) as at from test_nodes) n
    join (select *, row_number() over (partition by ws order by name) as at from test_nodes) m
      on m.ws = n.ws and m.at - n.at in (0, 3);
  -- A person's proposal, one for the editor alone, one of the loop's that cites the node's memory, and
  -- one of the loop's that its owner shared.
  insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                            proposed_by, private_to, shared_by, citations)
  select test_id(name || ' ' || what), test_id(ws), test_id(name), 1, '\\x00', '\\x00', '\\x00',
         test_id(case when what in ('cited', 'shared') then 'loop' else 'admin' end),
         case what when 'private' then test_id('editor') end, case what when 'shared' then test_id('editor') end,
         case when what in ('cited', 'shared')
              then jsonb_build_array(jsonb_build_object('kind', 'memory', 'ref', test_id(name || ' memory')))
              else '[]' end
    from test_nodes, unnest(array['plain', 'private', 'cited', 'shared']) what;
  analyze;`;

/** What the tests ask of both databases, as the caller: neither function is a definer. */
const ASKING = `
  -- Every row of each table the caller sees, a statement each. p_fresh: each works the set out anew.
  create function test_seen(p_fresh boolean) returns jsonb language plpgsql as $$
  declare
    v_seen jsonb := '{}';
    v_rows jsonb;
    v_read text[];
  begin
    foreach v_read slice 1 in array array[
      ['file_versions', 'id'], ['node_meta', 'node_id'], ['item_usage', 'item_kind || item_id'],
      ['file_blobs', 'id'], ['memory_targets', 'id'], ['improvements', 'id']] loop
      if p_fresh then
        perform set_config('app.readable_sorted_key', '', true);
      end if;
      execute format('select coalesce(jsonb_agg(k order by k), ''[]'') from (select (%s)::text as k from %I) r',
                     v_read[2], v_read[1]) into v_rows;
      v_seen := v_seen || jsonb_build_object(v_read[1], v_rows);
    end loop;
    return v_seen;
  end $$;

  -- What each of the statements does for each of these ids: how many rows, or why it is refused. All
  -- undone.
  create function test_written(p_statements jsonb, p_ids uuid[]) returns jsonb language plpgsql as $$
  declare
    v_said jsonb := '{}';
    v_each jsonb;
    v_name text;
    v_statement text;
    v_rows bigint;
    v_id uuid;
  begin
    for v_name, v_statement in select * from jsonb_each_text(p_statements) loop
      v_each := '{}';
      foreach v_id in array p_ids loop
        begin
          execute v_statement using v_id;
          get diagnostics v_rows = row_count;
          raise exception using errcode = 'OBT00';
        exception when others then
          v_each := v_each || jsonb_build_object(v_id, case sqlstate when 'OBT00' then v_rows::text else sqlstate end);
        end;
      end loop;
      v_said := v_said || jsonb_build_object(v_name, v_each);
    end loop;
    return v_said;
  end $$;

  -- A change of access inside the caller's own transaction that the caller may not make themselves.
  create function test_change(p_statement text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
  begin
    execute p_statement;
  end $$;
  grant execute on function test_id(text), test_seen(boolean), test_written(jsonb, uuid[]), test_change(text)
    to onebrain_app;`;

const TABLES = [
  'file_versions',
  'node_meta',
  'item_usage',
  'file_blobs',
  'memory_targets',
  'improvements',
] as const;

type Who = { principal: string; acts?: string; workspace?: string; board?: true };
const CALLERS: Record<string, Who> = {
  'an admin': { principal: 'admin' },
  "an admin's board": { principal: 'admin', board: true },
  'an editor': { principal: 'editor' },
  'an editor in a group': { principal: 'second' },
  'a viewer with grants': { principal: 'viewer' },
  "an editor's own agent": { principal: 'editor agent', acts: 'editor' },
  'a team agent with three grants': { principal: 'few grants' },
  'a team agent with 75 grants': { principal: 'many grants' },
  'a team agent with no grant': { principal: 'no grant' },
  'a person who is no member': { principal: 'stranger' },
  "another workspace's admin": { principal: 'elsewhere', workspace: 'other' },
  "another workspace's admin, asking here": { principal: 'elsewhere' },
  'the editor, a viewer in the other workspace': { principal: 'editor', workspace: 'other' },
};
const names = Object.keys(CALLERS);

/** Makes the transaction this caller's. */
function become(sql: postgres.TransactionSql, name: string) {
  const { principal, acts = principal, workspace = 'kenso', board } = CALLERS[name] as Who;
  return sql`select set_config('app.workspace_id', test_id(${workspace})::text, true),
                    set_config('app.principal_id', test_id(${principal})::text, true),
                    set_config('app.acts_as', test_id(${acts})::text, true),
                    set_config('app.board', ${board ? 'on' : ''}, true)`;
}
/** fn as this caller, in one snapshot, then undone. */
async function as<T>(
  side: Side,
  name: string,
  fn: (sql: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  const undone = new Error('undone');
  let result: T | undefined;
  await side.app
    .begin('isolation level repeatable read', async (sql) => {
      await become(sql, name);
      result = await fn(sql);
      throw undone;
    })
    .catch((error: unknown) => {
      if (error !== undone) throw error;
    });
  return result as T;
}

/**
 * The changes a caller meets in their own transaction. Each moves many nodes in or out of what most
 * callers read: folders closed, deleted and restored, and grants given and taken.
 */
const NODES_WRITTEN = `
  update nodes set access = case access when 'open' then 'restricted' else 'open' end
   where kind <> 'file' and visibility = 'workspace' and hashtext(name) % 4 = 0;
  update nodes set deleted_at = case when deleted_at is null then now() end where hashtext(name) % 9 = 0`;
const GRANTS_CHANGED = `
  delete from grants where hashtext(node_id::text) % 2 = 0;
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  select test_id('kenso'), test_id('kenso' || i), 'principal', p.id, case when i % 2 = 0 then 'view' else 'edit' end
    from principals p, unnest(array[1, 29, 46, 78]) i
   where p.id not in (test_id('editor agent'), test_id('elsewhere'))
  on conflict do nothing`;

type Seen = Record<(typeof TABLES)[number], string[]>;
type Ask = (sql: postgres.TransactionSql) => Promise<Seen>;
const ask = async (sql: postgres.TransactionSql, fresh = false) =>
  (await sql`select test_seen(${fresh}) as seen`)[0]?.seen as Seen;
/** The caller's set, as each of these leaves it for the statements that read the tables. */
const SETS: Record<string, Ask> = {
  'worked out anew for each statement': (sql) => ask(sql, true),
  'kept from the statement before': async (sql) => {
    await sql`select readable_node_ids()`;
    return ask(sql);
  },
  'kept for the request': async (sql) => {
    await sql`select set_config('app.readable_per_request', 'on', true)`;
    await sql`select readable_node_ids()`;
    return ask(sql);
  },
  'after a write to nodes': async (sql) => {
    await sql`select readable_node_ids()`;
    await sql`select test_change(${NODES_WRITTEN})`;
    return ask(sql);
  },
  'after a change of grants': async (sql) => {
    await sql`select readable_node_ids()`;
    await sql`select test_change(${GRANTS_CHANGED})`;
    return ask(sql);
  },
};

/** What differs between two answers: one line for each table or statement. */
function differences(
  what: string,
  mine: Record<string, unknown>,
  theirs: Record<string, unknown>,
): string[] {
  const differing = Object.keys(theirs).filter(
    (key) => JSON.stringify(mine[key]) !== JSON.stringify(theirs[key]),
  );
  return differing.map((key) => `${key}: ${what}`);
}
/** The tables that show some caller other rows than before, each with who and when. */
async function readsThatDiffer(sets = Object.keys(SETS)) {
  const all: Record<string, Seen> = {};
  const found = await Promise.all(
    names.flatMap((name) =>
      sets.map(async (set) => {
        const [mine, theirs] = await Promise.all(
          [now, before].map((side) => as(side, name, SETS[set] as Ask)),
        );
        all[`${name}, ${set}`] = theirs as Seen;
        return differences(`${name}, ${set}`, mine as Seen, theirs as Seen);
      }),
    ),
  );
  return { found: found.flat(), all };
}

/**
 * Files `from` to `to` in both databases, below every folder and skill in turn, in one statement: one
 * note for the sets that are kept (sql/442-readable-new-nodes.sql). Each has a row in three of the tables.
 */
const newFiles = (from: number, to: number) =>
  Promise.all(
    [now, before].map((side) =>
      side.admin.unsafe(`
        insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           visibility, current_version)
        select test_id('new' || i), p.workspace_id, p.id, 'file', 'new' || i, p.path || '/new' || i,
               p.ancestors || p.id, p.owner_principal_id, p.visibility, 1
          from generate_series(${from}, ${to}) i
          join (select n.*, row_number() over (order by path, id) as at, count(*) over () as many
                  from nodes n where kind <> 'file' and deleted_at is null) p on p.at = 1 + i * 7 % p.many;
        insert into file_versions (id, workspace_id, node_id, version, body_enc, body_hash, change_kind,
                                   author_principal_id, via, size_bytes)
        select test_id(name || ' v'), workspace_id, id, 1, '\\x00', 'h', 'create', owner_principal_id, 'rest', 1
          from nodes where name in (select 'new' || i from generate_series(${from}, ${to}) i);
        insert into file_blobs (id, workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
        select test_id(name || ' blob'), workspace_id, id, 1, 'application/pdf', 1, 'h', name, owner_principal_id
          from nodes where name in (select 'new' || i from generate_series(${from}, ${to}) i);
        insert into node_meta (node_id, workspace_id, updated_by)
        select id, workspace_id, owner_principal_id
          from nodes where name in (select 'new' || i from generate_series(${from}, ${to}) i);`),
    ),
  );
/** From here on this transaction takes no set that another one kept (440, 3.). */
const workOutAnew = (sql: postgres.TransactionSql) =>
  sql`select set_config('app.readable_keep', 'snapshot', true)`;
/** The text of this function, to run again. */
const definitionOf = async (signature: string) =>
  (await now.admin`select pg_get_functiondef(${signature}::regprocedure) as is`)[0]?.is as string;
/**
 * fn while readable_node_ids_now() answers the query `answers`, in which readable_node_ids_real() is
 * what it answered before. Its body is replaced and put back, and the function is never dropped: the
 * name of a kept set reads it by its id, which an open connection holds from when it last planned that
 * statement. One that planned while another function stood in its place (an autoanalyze has it plan
 * again) would find no name for any set once that one was dropped.
 */
async function whileItAnswers<T>(answers: string, fn: () => Promise<T>): Promise<T> {
  const worksOut = await definitionOf('readable_node_ids_now()');
  await now.admin.unsafe(`
    ${worksOut.replace('readable_node_ids_now', 'readable_node_ids_real')};
    alter function readable_node_ids_real() owner to onebrain_owner;
    create or replace function readable_node_ids_now() returns uuid[]
    language sql stable security definer set search_path = public, pg_temp as $$ ${answers} $$;`);
  try {
    return await fn();
  } finally {
    await now.admin.unsafe(`${worksOut}; drop function readable_node_ids_real();`);
  }
}
/**
 * What every caller sees through a set another transaction kept (440), then with 10 files in it that were
 * made since, then with 60. Up to 24 that the caller reads are put in their places one by one, more by
 * sorting the whole set once (442). `wrong`: a set that is not the one worked out anew, in order, with no
 * id twice and none null, and one that was worked out where it should have been taken.
 */
async function throughKeptSets() {
  const found: string[] = [];
  const wrong: string[] = [];
  const added: Record<string, number> = {};
  // Replaced and put back, never dropped: an open connection would go on with the one that is gone, find
  // no name for a set, and work each out from then on.
  const worksOut = await definitionOf('readable_node_ids_now()');
  const says = worksOut.replace(
    /\nbegin\n/,
    "\nbegin\n  perform set_config('test.worked_out', 'yes', true);\n",
  );
  expect(says).not.toBe(worksOut);
  await now.admin.unsafe(says);
  try {
    // Read committed and committed, as a request is: such a transaction keeps its set for the others.
    for (const name of names) {
      await now.app.begin(async (sql) => {
        await become(sql, name);
        await sql`select readable_node_ids()`;
      });
    }
    for (const [what, from, to] of [
      ['kept', 0, 0],
      ['kept, 10 new', 1, 10],
      ['kept, 60 new', 11, 60],
    ] as const) {
      if (to > 0) await newFiles(from, to);
      await Promise.all(
        names.map(async (name) => {
          const [mine, theirs] = await Promise.all([
            as(now, name, async (sql) => {
              const seen = await ask(sql);
              const [set] = await sql`
                select ids = array(select distinct id from unnest(ids) id order by id)
                       and array_position(ids, null) is null as in_order,
                       coalesce(current_setting('test.worked_out', true), '') = '' as taken,
                       (select count(*)::int from unnest(ids) id
                         where id in (select test_id('new' || i) from generate_series(1, 60) i)) as added,
                       ids
                  from (select readable_node_ids() as ids offset 0) asked`;
              await workOutAnew(sql);
              const [anew] = await sql`select readable_node_ids() as ids`;
              if (!set?.in_order) wrong.push(`${name}, ${what}: not in order`);
              if (!set?.taken) wrong.push(`${name}, ${what}: worked out`);
              if (`${set?.ids}` !== `${anew?.ids}`) wrong.push(`${name}, ${what}: another set`);
              added[`${name}, ${what}`] = set?.added;
              return seen;
            }),
            as(before, name, async (sql) => {
              await workOutAnew(sql);
              return ask(sql, true);
            }),
          ]);
          found.push(...differences(`${name}, ${what}`, mine, theirs));
        }),
      );
    }
  } finally {
    for (const side of [now, before]) {
      await side.admin.unsafe(`
        delete from node_meta where node_id in (select test_id('new' || i) from generate_series(1, 60) i);
        delete from file_blobs where node_id in (select test_id('new' || i) from generate_series(1, 60) i);
        delete from file_versions where node_id in (select test_id('new' || i) from generate_series(1, 60) i);
        delete from nodes where id in (select test_id('new' || i) from generate_series(1, 60) i);`);
    }
    await now.admin.unsafe(worksOut);
  }
  return { found, wrong, added };
}

/** Every write the policies of the seven tables have a say in, for one id. */
const WRITES = {
  'file_versions: insert': `insert into file_versions (workspace_id, node_id, version, body_enc, body_hash,
     change_kind, author_principal_id, via, size_bytes)
     values (app_workspace_id(), $1, 9, '\\x00', 'h', 'edit', app_principal_id(), 'rest', 1)`,
  'file_versions: insert, read back': `insert into file_versions (workspace_id, node_id, version, body_enc,
     body_hash, change_kind, author_principal_id, via, size_bytes)
     values (app_workspace_id(), $1, 9, '\\x00', 'h', 'edit', app_principal_id(), 'rest', 1) returning id`,
  'file_blobs: insert, read back': `insert into file_blobs (workspace_id, node_id, version, media_type,
     size_bytes, bytes_hash, store_key, created_by)
     values (app_workspace_id(), $1, 9, 'application/pdf', 1, 'h', 'k', app_principal_id()) returning id`,
  'node_meta: insert': `insert into node_meta (node_id, workspace_id, updated_by)
     values ($1, app_workspace_id(), app_principal_id())`,
  'node_meta: upsert': `insert into node_meta (node_id, workspace_id, updated_by)
     values ($1, app_workspace_id(), app_principal_id())
     on conflict (node_id) do update set updated_by = excluded.updated_by`,
  'node_meta: update': `update node_meta set tags = '{x}' where node_id = $1`,
  'node_meta: delete': `delete from node_meta where node_id = $1`,
  'improvements: insert, read back': `insert into improvements (workspace_id, node_id, base_version, title_enc,
     why_enc, new_body_enc, proposed_by)
     values (app_workspace_id(), $1, 1, '\\x00', '\\x00', '\\x00', app_principal_id()) returning id`,
  'improvements: update': `update improvements set status = 'dismissed' where node_id = $1`,
  'usage_events: insert of a file': `insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
     values (app_workspace_id(), 'file', $1, app_principal_id(), 'read')`,
  'usage_events: insert of a skill': `insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
     values (app_workspace_id(), 'skill', $1, app_principal_id(), 'read')`,
  'usage_events: insert of its memory': `insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
     select app_workspace_id(), 'memory', test_id(name || ' memory'), app_principal_id(), 'read'
       from test_nodes where test_id(name) = $1`,
  'usage_events: insert in the workspace of its node': `insert into usage_events (workspace_id, item_kind,
     item_id, principal_id, event)
     select test_id(ws), 'file', $1, app_principal_id(), 'read' from test_nodes where test_id(name) = $1`,
};
type Written = Record<string, Record<string, string>>;
/** What each of WRITES does as this caller, for each of these nodes. */
const written = (side: Side, name: string, ids: string[], changed?: string) =>
  as(side, name, async (sql) => {
    await sql`select readable_node_ids()`;
    if (changed) await sql`select test_change(${changed})`;
    const [row] =
      await sql`select test_written(${JSON.stringify(WRITES)}::jsonb, ${ids}::uuid[]) as said`;
    return row?.said as Written;
  });
async function writesThatDiffer(ids: string[], callers = names, changed?: string) {
  const all: Record<string, Written> = {};
  const found = await Promise.all(
    callers.map(async (name) => {
      const [mine, theirs] = await Promise.all(
        [now, before].map((side) => written(side, name, ids, changed)),
      );
      all[name] = theirs as Written;
      return differences(name, mine as Written, theirs as Written);
    }),
  );
  return { found: found.flat(), all };
}
/** Every nth node of both workspaces. */
const nodeIds = async (nth = 1) =>
  (
    await now.admin`
      select id from (select id, row_number() over (order by path, id) as at from nodes) n
       where at % ${nth} = 0`
  ).map((row) => row.id as string);
const tablesOf = (found: string[]) => [
  ...new Set(found.map((line) => line.slice(0, line.indexOf(':')))),
];

beforeAll(async () => {
  const side = async (): Promise<Side> => {
    const database = await createTestDatabase();
    const admin = database.connect('admin').$client;
    await admin.unsafe(TREE);
    await admin.unsafe(ASKING);
    await admin`grant select on test_nodes to onebrain_app`;
    return { database, admin, app: database.connect('app').$client };
  };
  [now, before] = (await Promise.all([side(), side()])) as [Side, Side];
  await before.admin.unsafe(
    readFileSync(new URL('./support/readable-hashed.sql', import.meta.url), 'utf8'),
  );
});
afterAll(() => Promise.all([now?.database.drop(), before?.database.drop()]));

it('says which policies look a node up in the set, which of them asks for it once, and which hash it', async () => {
  const forms = async (side: Side) => {
    const rows = await side.admin`
      select tablename as name, coalesce(qual, '') || coalesce(with_check, '') as rule
        from pg_policies
       where 'onebrain_app' = any(roles) and coalesce(qual, '') || coalesce(with_check, '') like '%readable_node_ids%'
       order by 1`;
    const having = (test: (rule: string) => boolean) =>
      rows.filter((row) => test(row.rule)).map((row) => row.name);
    const asks = (rule: string) => rule.split('readable_node_ids()').length - 1;
    return {
      hashes: having((rule) => rule.includes('unnest(( SELECT readable_node_ids()')),
      looksUp: having((rule) => rule.includes('width_bucket(') && asks(rule) === 2),
      looksUpAskingOnce: having((rule) => rule.includes('width_bucket(') && asks(rule) === 1),
    };
  };
  const six = ['chunk_embeddings', 'chunks', 'memories', 'memory_counts', 'nodes', 'source_items'];
  // Asked about few rows, or after a write to nodes: they stay as they were (DEV-37796).
  const kept = ['dream_runs', 'folder_reviewers', 'grants', 'quality_daily', 'skill_versions'];
  const usage = 'usage_events';
  expect(await forms(now)).toEqual({
    hashes: kept,
    looksUp: [...six, ...TABLES.filter((table) => table !== 'file_versions'), usage].sort(),
    looksUpAskingOnce: ['file_versions'],
  });
  expect(await forms(before)).toEqual({
    hashes: [...kept, ...TABLES, usage].sort(),
    looksUp: six,
    looksUpAskingOnce: [],
  });
});

describe('every kind of caller', () => {
  it('sees the rows of before in the six tables they read, however their set came about', async () => {
    const { found, all } = await readsThatDiffer();
    expect(found).toEqual([]);
    // And the callers and the sets do differ, or the same rows would say little.
    for (const table of TABLES) {
      const rows = (name: string, set = 'kept from the statement before') =>
        all[`${name}, ${set}`]?.[table] ?? [];
      const counts = [
        rows('an admin'),
        rows('an editor'),
        rows('a team agent with three grants'),
        rows('a team agent with no grant'),
      ].map((seen) => seen.length);
      expect(counts, table).toEqual([...counts].sort((a, b) => b - a));
      expect(new Set(counts).size, `${table}: ${counts}`).toBe(4);
      expect(counts.at(-1), table).toBe(0);
      expect(rows('a person who is no member'), table).toEqual([]);
      expect(rows("another workspace's admin").length, table).toBeGreaterThan(0);
      for (const change of ['after a write to nodes', 'after a change of grants']) {
        expect(rows('a viewer with grants', change), `${table} ${change}`).not.toEqual(
          rows('a viewer with grants'),
        );
      }
    }
  });

  it('sees the rows of before through a set others kept, and through one with new files put in it', async () => {
    const { found, wrong, added } = await throughKeptSets();
    expect(wrong).toEqual([]);
    expect(found).toEqual([]);
    // Both ways into the set were gone, and some callers read none of the new files.
    expect(added['an admin, kept, 10 new']).toBeGreaterThan(0);
    expect(added['an admin, kept, 60 new']).toBeGreaterThan(24);
    expect(added['a team agent with three grants, kept, 60 new']).toBeGreaterThan(0);
    expect(added['a team agent with three grants, kept, 60 new']).toBeLessThan(25);
    expect(added['a team agent with no grant, kept, 60 new']).toBe(0);
  });

  it('is let write, or refused, as before', async () => {
    const { found, all } = await writesThatDiffer(await nodeIds(3));
    expect(found).toEqual([]);
    const said = (name: string, write: string) => new Set(Object.values(all[name]?.[write] ?? {}));
    for (const write of Object.keys(WRITES)) {
      // Refused, or no row of theirs to change, and done: both, for a caller who may write some nodes.
      expect(said('an editor', write).size, write).toBeGreaterThan(1);
      expect(said('a person who is no member', write).size, write).toBe(1);
    }
  });

  it.each([
    ['a write to nodes', NODES_WRITTEN],
    ['a change of grants', GRANTS_CHANGED],
  ])(
    'is let write, or refused, as before after %s in the same transaction',
    async (_what, change) => {
      const { found } = await writesThatDiffer(await nodeIds(9), names, change);
      expect(found).toEqual([]);
    },
  );

  it('sees the rows of before when another transaction changes access during a request', async () => {
    const agent = 'a team agent with three grants';
    const seen = await Promise.all(
      [now, before].map((side) =>
        as(side, agent, async (sql) => {
          await sql`select set_config('app.readable_per_request', 'on', true)`;
          const first = await ask(sql);
          await side.admin`delete from grants where grantee_id = test_id('few grants') and role = 'edit'`;
          return { first, second: await ask(sql) };
        }),
      ),
    );
    const next = await Promise.all([now, before].map((side) => as(side, agent, (sql) => ask(sql))));
    for (const side of [now, before]) {
      await side.admin`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        values (test_id('kenso'), test_id('kenso29'), 'principal', test_id('few grants'), 'edit')`;
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]?.second).toEqual(seen[0]?.first); // the request answers as it began
    expect(next[0]).toEqual(next[1]);
    expect(next[0]).not.toEqual(seen[0]?.first); // and the next one sees the change
  });
});

describe('what these tests are there to catch', () => {
  const some = ['an admin', 'an editor', 'a team agent with 75 grants'];

  it('a set that is not sorted: rows go missing in every one of the seven', async () => {
    const byHash =
      'select array(select id from unnest(readable_node_ids_real()) id order by md5(id::text))';
    await whileItAnswers(byHash, async () => {
      const reads = await readsThatDiffer(['kept from the statement before']);
      expect(tablesOf(reads.found).sort()).toEqual([...TABLES].sort());
      const writes = await writesThatDiffer(await nodeIds(4), some);
      expect(tablesOf(writes.found)).toContain('usage_events');
    });
    expect((await readsThatDiffer(['kept from the statement before'])).found).toEqual([]);
  });

  it('a kept set with the new files at its end, not in their places: rows go missing', async () => {
    const made = await definitionOf('readable_with_new(uuid[],uuid[])');
    const inPlace =
      /if cardinality\(v_add\) > 24 then[\s\S]*return v_all \|\| p_ids\[v_at \+ 1:\];/;
    expect(made).toMatch(inPlace);
    await now.admin.unsafe(made.replace(inPlace, 'return p_ids || v_add;'));
    try {
      const { found, wrong } = await throughKeptSets();
      expect(wrong).toContain('an admin, kept, 10 new: not in order');
      expect(tablesOf(found)).toEqual(expect.arrayContaining(['file_versions', 'node_meta']));
    } finally {
      await now.admin.unsafe(made);
    }
  });

  it("a set that names the other workspace's nodes: the workspace condition of each of the seven holds alone", async () => {
    // Nothing makes such a set: it is worked out for one workspace. With it the look-up lets the rows of
    // the other workspace through, and only the condition beside it keeps them out. A target also names
    // a memory, whose own policy hides the other workspace's: so here are targets of the other workspace
    // at memories of this one, which no foreign key lets in.
    const [key] = await now.admin`
      select pg_get_constraintdef(oid) as is from pg_constraint where conname = 'memory_targets_memory_fk'`;
    await now.admin.unsafe(`
      alter table memory_targets drop constraint memory_targets_memory_fk;
      insert into memory_targets (workspace_id, memory_id, node_id, score)
      select test_id('other'), id, test_id('other1'), 1 from memories where workspace_id = test_id('kenso');`);
    const theirs = (
      await now.admin`select id from nodes where workspace_id = test_id('other') order by id`
    ).map((row) => row.id as string);
    const reads = async () => (await readsThatDiffer(['kept from the statement before'])).found;
    /** What a use of the other workspace's nodes, written there, ends in for each of these callers. */
    const uses = async () => {
      const said = await Promise.all(some.map((name) => written(now, name, theirs)));
      const write = 'usage_events: insert in the workspace of its node';
      return [...new Set(said.flatMap((each) => Object.values(each[write] ?? {})))];
    };
    /** What `fn` answers while the policy of this table that looks a node up has no such condition. */
    const without = async <T>(table: string, fn: () => Promise<T>): Promise<T> => {
      const [policy] = await now.admin`
        select policyname as name, coalesce(qual, with_check) as rule, qual is null as checks
          from pg_policies where tablename = ${table} and coalesce(qual, with_check) like '%width_bucket(%'`;
      const { name, rule, checks } = policy as { name: string; rule: string; checks: boolean };
      const open = rule.replace(
        'workspace_id = ( SELECT app_workspace_id() AS app_workspace_id)',
        'true',
      );
      expect(open, table).not.toBe(rule);
      const put = (is: string) =>
        now.admin.unsafe(
          `alter policy ${name} on ${table} ${checks ? 'with check' : 'using'} (${is})`,
        );
      await put(open);
      try {
        return await fn();
      } finally {
        await put(rule);
      }
    };
    const andTheirs = `select array(select unnest(readable_node_ids_real()) as id
      union select id from nodes where workspace_id <> app_workspace_id() order by id)`;
    const check = async () => {
      const named = await as(
        now,
        'an admin',
        (sql) => sql`select unnest(readable_node_ids()) as id`,
      );
      expect(named.map((row) => row.id)).toEqual(expect.arrayContaining(theirs));
      expect(await reads()).toEqual([]);
      expect(await uses()).toEqual(['42501']);
      for (const table of TABLES) expect(tablesOf(await without(table, reads))).toEqual([table]);
      expect(await without('usage_events', uses)).toEqual(['1']);
    };
    try {
      await whileItAnswers(andTheirs, check);
    } finally {
      await now.admin.unsafe(`
        delete from memory_targets where workspace_id = test_id('other')
           and memory_id in (select id from memories where workspace_id = test_id('kenso'));
        alter table memory_targets add constraint memory_targets_memory_fk ${key?.is};`);
    }
  });

  it('one row that is hidden from everybody, in each of the seven', async () => {
    const keys = { node_meta: 'node_id', item_usage: 'item_id' } as Record<string, string>;
    for (const table of TABLES) {
      const key = keys[table] ?? 'id';
      const [row] = await as(now, 'an admin', (sql) =>
        sql.unsafe(`select ${key} as id from ${table} limit 1`),
      );
      await now.admin.unsafe(`create policy hides_one on ${table} as restrictive for select
        to onebrain_app using (${key} <> '${row?.id}')`);
      try {
        const { found } = await readsThatDiffer(['kept from the statement before']);
        expect(tablesOf(found), table).toEqual([table]);
      } finally {
        await now.admin.unsafe(`drop policy hides_one on ${table}`);
      }
    }
    const ids = await nodeIds();
    const usage = 'usage_events: insert of a file';
    const may = (await written(now, 'an admin', ids))[usage] ?? {};
    const one = ids.find((id) => may[id] === '1') as string;
    await now.admin.unsafe(`create policy hides_one on usage_events as restrictive for insert
      to onebrain_app with check (item_id <> '${one}')`);
    try {
      const { found } = await writesThatDiffer([one], some);
      expect(found).toContain(`${usage}: an admin`);
    } finally {
      await now.admin.unsafe('drop policy hides_one on usage_events');
    }
  });
});
