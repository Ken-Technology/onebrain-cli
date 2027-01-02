// DEV-35560, packages/db/sql/440-readable-until-access-changes.sql: a caller's readable folders are
// kept under a name, and a statement takes a kept set only under the name it works out itself. That
// is right while the name says everything the set is worked out from. This file reads that list
// from readable_node_ids_now() itself, from its text and from what it touches when it runs, and
// holds the name and the triggers to it: whoever has the function read one thing more (a table, a
// column of nodes, a setting, a function of ours) fails here until the name or a trigger says it.
// Since 442-readable-new-nodes.sql (DEV-35179) a set is also made of a kept one and the nodes that
// are new since: readable_with_new() asks access_level() for each. So the same holds for what those two
// read, and this file walks all three.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let ws = '';
const people: Record<string, string> = {};

/** The functions of ours, by name: what each calls and reads is found in its text. */
let ours: Map<string, string>;
/** ROOTS and every function of ours they call, themselves or through another. */
let reached: string[];
let text = ''; // of all of those, one after the other

/** What works a set out: the whole of it, and the new nodes of a kept one. */
const ROOTS = ['readable_node_ids_now', 'readable_with_new'];

const TABLES = ['grants', 'group_members', 'nodes', 'workspace_members'];
const SETTINGS = ['app.acts_as', 'app.board', 'app.workspace_id'];
const FUNCTIONS = [
  'access_level',
  'app_acts_as',
  'app_board',
  'app_workspace_id',
  'board_role',
  'readable_node_ids_now',
  'readable_with_new',
];
/** What the set reads of a row of nodes. The other three tables are ended by any write. */
const NODE_COLUMNS = [
  'access',
  'ancestors',
  'deleted_at',
  'id',
  'kind',
  'owner_principal_id',
  'visibility',
  'workspace_id',
];

const sourceOf = async (name: string) => {
  const [row] = await seed`select prosrc from pg_proc where proname = ${name}`;
  return String(row?.prosrc);
};
const definitionOf = async (signature: string) => {
  const [row] = await seed`select pg_get_functiondef(${signature}::regprocedure) as text`;
  return String(row?.text);
};

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  const rows = await seed`
    select p.proname as name, string_agg(p.prosrc, E'\n') as source from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.prolang <> 12 and p.prolang <> 13
     group by p.proname`;
  ours = new Map(rows.map((row) => [String(row.name), String(row.source)]));
  const calls = (source: string) =>
    [...ours.keys()].filter((name) => new RegExp(`\\b${name}\\s*\\(`).test(source));
  const found = new Set(ROOTS);
  for (const name of found) for (const called of calls(ours.get(name) ?? '')) found.add(called);
  reached = [...found].sort();
  text = reached.map((name) => ours.get(name)).join('\n');

  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await seed`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`;
  ws = workspace?.id;
  for (const [name, role] of [
    ['admin', 'admin'],
    ['editor', 'editor'],
    ['viewer', 'viewer'],
    ['outsider', null],
    ['many', null],
  ] as const) {
    const [row] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    people[name] = row?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    }
  }
  // 80 folders, each with a file; one in four restricted, one in ten deleted. The outsider has a
  // few grants and a group, "many" more grants than the function compares one by one (64).
  await seed`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy, deleted_at)
    select ${ws}, 'folder', 'f' || i, 'f' || i, ${people.admin as string}, 'workspace',
           case when i % 4 = 0 then 'restricted' else 'open' end, 'inherit', case when i % 10 = 0 then now() end
      from generate_series(1, 80) i`;
  await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
    select ${ws}, f.id, 'file', 'a.md', f.path || '/a.md', array[f.id], ${people.admin as string}, 'workspace', 1
      from nodes f where f.workspace_id = ${ws}`;
  await seed`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${ws}, 'folder', 'me', 'me', ${people.editor as string}, 'private')`;
  const [group] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`;
  await seed`
    insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${group?.id}, ${people.outsider as string})`;
  await seed`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${ws}, f.id, 'principal', ${people.many as string}, 'view' from nodes f
     where f.workspace_id = ${ws} and f.kind = 'folder' and f.visibility = 'workspace' order by f.path limit 70`;
  await seed`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${ws}, f.id, k.kind, case k.kind when 'group' then ${group?.id}::uuid else ${people.outsider as string}::uuid end, 'view'
      from nodes f, (values ('principal'), ('group')) k (kind)
     where f.workspace_id = ${ws} and f.path in ('f4', 'f8', 'f11')`;
});
afterAll(async () => {
  await database?.drop();
});

describe('what the readable folders are worked out from, by the functions that do', () => {
  it('calls five functions of ours, and one of them for a table: access_level, for a new node', () => {
    expect(reached).toEqual(FUNCTIONS);
    // No statement is put together at run time: what the text names is all it can read.
    expect(text).not.toMatch(/\bexecute\b/i);
    expect(text).not.toMatch(
      /\bquery_to_xml|\bdblink|\bpg_read_file|\bcurrent_user\b|\bsession_user\b/i,
    );
  });

  it('reads four tables', async () => {
    const named = [...text.matchAll(/\b(?:from|join)\s+([a-z_]+)\b/g)].map((match) => match[1]);
    const tables = await seed`
      select tablename from pg_tables where schemaname = 'public' and tablename in ${seed(named as string[])}`;
    expect(tables.map((row) => row.tablename).sort()).toEqual(TABLES);
    // And every relation it names is one of them, or no relation at all (unnest).
    const relations = await seed`
      select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ${seed(named as string[])}`;
    expect(relations.map((row) => row.relname).sort()).toEqual(TABLES);
  });

  it('reads three settings', () => {
    const settings = [...text.matchAll(/current_setting\(\s*'([^']+)'/g)].map((match) => match[1]);
    expect([...new Set(settings)].sort()).toEqual(SETTINGS);
    // Nothing else of the session or the moment: no role, no clock, no random number.
    expect(text).not.toMatch(
      /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|random|current_date|current_timestamp)\b/i,
    );
  });

  it('reads eight columns of a node', async () => {
    const source = ours.get('readable_node_ids_now') ?? '';
    const letters = (of: string) =>
      [...of.matchAll(/\bnodes\s+([a-z]+)\b/g)].map((match) => match[1]).sort();
    const columnsOf = (of: string, as: string) =>
      [
        ...new Set([...of.matchAll(new RegExp(`\\b[${as}]\\.([a-z_]+)\\b`, 'g'))].map((m) => m[1])),
      ].sort();
    // The function names nodes as n and as b, and nothing else by those letters.
    expect(letters(source)).toEqual(['b', 'b', 'b', 'n', 'n']);
    expect(columnsOf(source, 'nb')).toEqual(NODE_COLUMNS);
    // A new node is asked about by its own fields, all but its kind, and by those of the nodes above it.
    const added = ours.get('readable_with_new') ?? '';
    expect(letters(added)).toEqual(['n']);
    expect(columnsOf(added, 'n')).toEqual(NODE_COLUMNS.filter((column) => column !== 'kind'));
    const level = ours.get('access_level') ?? '';
    expect(letters(level)).toEqual(['p']);
    expect(columnsOf(level, 'p')).toEqual(['access', 'deleted_at', 'id', 'workspace_id']);
  });

  it('touches those four tables and no other when it runs, for every kind of caller', async () => {
    const touched = new Set<string>();
    const sets: Record<string, number> = {};
    for (const [who, board] of [
      ['admin', false],
      ['admin', true],
      ['editor', false],
      ['viewer', false],
      ['outsider', false],
      ['many', false],
    ] as const) {
      // A connection of its own: the counts are the connection's since it last reported them, and
      // a pooled one has other transactions' in them.
      const one = postgres(database.url, { max: 1, onnotice: () => {} });
      try {
        await one.begin(async (tx) => {
          await tx`
            select set_config('app.workspace_id', ${ws}, true), set_config('app.acts_as', ${people[who] as string}, true),
                   set_config('app.board', ${board ? 'on' : ''}, true)`;
          const [row] = await tx`select cardinality(readable_node_ids_now()) as ids`;
          sets[`${who}${board ? ' (board)' : ''}`] = row?.ids;
          // Every node as a new one, to a set of none: the same nodes, from the same tables.
          const [added] = await tx`
            select cardinality(readable_with_new('{}', (select array_agg(id) from nodes))) as ids`;
          expect(added?.ids, who).toBe(row?.ids);
          const read = await tx`
            select relname from pg_stat_xact_all_tables
             where coalesce(seq_scan, 0) + coalesce(idx_scan, 0) > 0 and schemaname not in ('pg_catalog', 'pg_toast')`;
          for (const table of read) touched.add(String(table.relname));
        });
      } finally {
        await one.end({ timeout: 5 });
      }
    }
    expect([...touched].sort()).toEqual(TABLES);
    // Each caller went another way through the function: 72 live folders and their files, 16 of
    // the folders restricted, the editor's own private folder, 63 live folders granted to "many".
    expect(sets).toEqual({
      admin: 144,
      'admin (board)': 112,
      editor: 113,
      viewer: 112,
      outsider: 6,
      many: 126,
    });
  });
});

describe('the name of a kept set', () => {
  it('says the caller, the board, each of those functions, each table and the changes to access', async () => {
    const source = await sourceOf('readable_node_ids');
    for (const setting of ['app_workspace_id()', 'app_acts_as()', 'app_board()']) {
      expect(source, setting).toContain(setting);
    }
    const signatures = await seed`
      select p.oid::regprocedure::text as signature from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname in ${seed(FUNCTIONS)}`;
    expect(signatures).toHaveLength(FUNCTIONS.length);
    for (const { signature } of signatures) {
      expect(source, signature).toContain(`pg_get_functiondef('${signature}'::regprocedure)`);
    }
    for (const table of TABLES) {
      expect(source, table).toContain(`pg_relation_filenode('${table}')`);
    }
    expect(source).toContain('from access_changes c');
    expect(source).toContain('from access_new_nodes a');
  });

  it('is another one for each thing it says', async () => {
    const admin = people.admin as string;
    const nameOf = async (who: string, board = false) => {
      await seed.begin(async (tx) => {
        await tx`
          select set_config('app.workspace_id', ${ws}, true), set_config('app.acts_as', ${who}, true),
                 set_config('app.board', ${board ? 'on' : ''}, true)`;
        await tx`select cardinality(readable_node_ids())`;
      });
      const [row] = await seed`
        select name from readable_kept where caller like ${`${ws} ${who}%`} order by id desc limit 1`;
      return String(row?.name);
    };
    const first = await nameOf(admin);
    expect(await nameOf(admin)).toBe(first);
    const names = new Set([first]);
    const another = (name: string, what: string) => {
      expect(names.has(name), what).toBe(false);
      names.add(name);
    };
    another(await nameOf(people.editor as string), 'another caller');
    another(await nameOf(admin, true), 'the board');
    for (const signature of [
      'board_role(text)',
      'app_board()',
      'app_acts_as()',
      'app_workspace_id()',
      'readable_node_ids_now()',
      'access_level(uuid,uuid[],text,uuid,text,boolean)',
      'readable_with_new(uuid[],uuid[])',
    ]) {
      const made = await definitionOf(signature);
      // The same function, said again with a comment in it: another text for Postgres to run.
      await seed.unsafe(made.replace(/\$function\$/, '$function$ /* again */'));
      another(await nameOf(admin), signature);
      await seed.unsafe(made);
      expect(await nameOf(admin), signature).toBe(first);
    }
    for (const table of TABLES.filter((name) => name !== 'nodes')) {
      await seed.unsafe(`vacuum full ${table}`);
      another(await nameOf(admin), `a new file for ${table}`);
    }
    await seed`update nodes set name = name where workspace_id = ${ws} and path = 'f1'`;
    another(await nameOf(admin), 'a change to access');
  });
});

describe('the triggers that end kept sets', () => {
  it('fire for every statement on three of the tables, and on nodes for all but a new version and a new node', async () => {
    const triggers = await seed`
      select c.relname as "table", pg_get_triggerdef(t.oid) as made
        from pg_trigger t join pg_class c on c.oid = t.tgrelid
       where t.tgfoid = 'access_changed()'::regprocedure and t.tgenabled = 'O' order by c.relname`;
    expect(triggers.map((row) => row.table)).toEqual(TABLES);
    const columns = (
      await seed`
      select attname from pg_attribute
       where attrelid = 'nodes'::regclass and attnum > 0 and not attisdropped`
    ).map((row) => String(row.attname));
    for (const { table, made } of triggers) {
      if (table !== 'nodes') {
        expect(made, table).toContain('BEFORE INSERT OR DELETE OR UPDATE OR TRUNCATE ON');
        continue;
      }
      // A column added to nodes is in neither list until somebody decides: this fails until then.
      const named = /UPDATE OF (.*?) OR TRUNCATE/.exec(made)?.[1]?.split(', ') ?? [];
      expect([...named, 'current_version', 'updated_at'].sort()).toEqual([...columns].sort());
      expect(made).toMatch(/^CREATE TRIGGER \w+ BEFORE DELETE OR UPDATE OF /);
      // Every column the set reads is named, so an update of one leaves its row before it writes.
      for (const column of NODE_COLUMNS) expect(named, column).toContain(column);
    }
    // An insert has a trigger of its own, which sees the rows as they were stored.
    const added = await seed`
      select c.relname as "table", t.tgenabled as enabled, pg_get_triggerdef(t.oid) as made
        from pg_trigger t join pg_class c on c.oid = t.tgrelid
       where t.tgfoid = 'access_nodes_added()'::regprocedure`;
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ table: 'nodes', enabled: 'O' });
    expect(added[0]?.made).toContain(
      'AFTER INSERT ON public.nodes REFERENCING NEW TABLE AS nodes_added FOR EACH STATEMENT',
    );
  });

  it('compare, after an update of nodes, exactly the columns the set reads', async () => {
    const source = await sourceOf('access_changed_nodes');
    const lists = [
      ...source.matchAll(/select\s+((?:[no]\.[a-z_]+,?\s*)+)from\s+(nodes_after|nodes_before)/g),
    ];
    expect(lists.map((match) => match[2])).toEqual(['nodes_after', 'nodes_before']);
    for (const [, list] of lists) {
      expect(
        (list as string)
          .split(',')
          .map((column) => column.trim().slice(2))
          .sort(),
      ).toEqual(NODE_COLUMNS);
    }
    const [trigger] = await seed`
      select pg_get_triggerdef(t.oid) as made, t.tgenabled as enabled from pg_trigger t
       where t.tgfoid = 'access_changed_nodes()'::regprocedure`;
    expect(trigger?.enabled).toBe('O');
    expect(trigger?.made).toContain(
      'AFTER UPDATE ON public.nodes REFERENCING OLD TABLE AS nodes_before NEW TABLE AS nodes_after FOR EACH STATEMENT',
    );
  });

  it('leave a row for a change to each column the set reads, and for no other change of a row', async () => {
    const changes = async () =>
      (await seed`select seq from access_changes order by seq`).map((row) => String(row.seq));
    const [file] =
      await seed`select id, parent_id from nodes where workspace_id = ${ws} and path = 'f1/a.md'`;
    // A row trigger writes the column behind a statement that names current_version alone.
    await seed.unsafe(`
      create function test_set() returns trigger language plpgsql as $$
      declare v jsonb := to_jsonb(new) || current_setting('test.set')::jsonb;
      begin return jsonb_populate_record(new, v); end $$;
      create trigger test_set before update of current_version on nodes
        for each row when (current_setting('test.set', true) <> '') execute function test_set()`);
    let id = String(file?.id);
    const bump = (set: Record<string, unknown>) =>
      seed.begin(async (tx) => {
        await tx`select set_config('test.set', ${JSON.stringify(set)}, true)`;
        const rows =
          await tx`update nodes set current_version = current_version + 1 where id = ${id} returning id`;
        expect(rows).toHaveLength(1);
        id = String(rows[0]?.id);
      });
    try {
      const VALUES: Record<string, unknown> = {
        id: randomUUID(),
        workspace_id: ws, // the same: no other workspace has the row's parent
        deleted_at: '2026-12-28T00:00:00Z',
        access: 'restricted',
        ancestors: [],
        visibility: 'workspace',
        owner_principal_id: people.editor,
        kind: 'skill',
      };
      const SAME = new Set(['workspace_id', 'visibility']);
      for (const column of NODE_COLUMNS) {
        const before = await changes();
        await bump({ [column]: VALUES[column] });
        const after = await changes();
        if (SAME.has(column)) expect(after, column).toEqual(before);
        else expect(after, column).not.toEqual(before);
      }
      for (const [column, value] of [
        ['name', 'b.md'],
        ['write_policy', 'inherit'],
        ['created_at', '2026-12-01T00:00:00Z'],
        ['updated_at', '2026-12-01T00:00:00Z'],
      ] as const) {
        const before = await changes();
        await bump({ [column]: value });
        expect(await changes(), column).toEqual(before);
      }
    } finally {
      await seed.unsafe('drop trigger test_set on nodes; drop function test_set()');
    }
  });
});
