// DEV-37711: access_level (sql/30-access.sql) is plpgsql with plan_cache_mode = force_generic_plan, so a
// connection plans the rule once and not on every call. That may change no answer: it is held here to
// the SQL function it was (support/access-level-before.sql), for every kind of caller and node, for a
// row a statement is writing, after a change in the same transaction, and over the migration.
import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations, type Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const BEFORE = readFileSync(new URL('./support/access-level-before.sql', import.meta.url), 'utf8');
/** The rule's arguments from a row `n` of nodes, as the policies and node_access pass them. */
const ARGS = `n.id, n.ancestors, n.visibility::text, n.owner_principal_id, n.access::text,
              n.deleted_at is not null`;
const RULE = `select l.lanname as language, p.proconfig as settings
                from pg_proc p join pg_language l on l.oid = p.prolang
               where p.oid = 'access_level(uuid, uuid[], text, uuid, text, boolean)'::regprocedure`;
const PLPGSQL = {
  language: 'plpgsql',
  settings: ['search_path=public, pg_temp', 'plan_cache_mode=force_generic_plan'],
};

/** The id of what the generated workspace calls `name`: md5(name)::uuid, as its SQL below makes it. */
const ids = new Map<string, string>();
const id = (name: string): string => {
  const known = ids.get(name);
  if (!known) throw new Error(`no id for ${name}`);
  return known;
};
type Asker = { who: string | null; person?: string; board?: true };
const CALLERS: Record<string, Asker> = {
  admin: { who: 'admin' },
  editor: { who: 'editor' },
  viewer: { who: 'viewer' },
  "admin's board": { who: 'admin', board: true },
  "editor's board": { who: 'editor', board: true },
  "viewer's board": { who: 'viewer', board: true },
  "admin's agent": { who: 'adminAgent', person: 'admin' },
  "editor's agent": { who: 'editorAgent', person: 'editor' },
  "viewer's agent": { who: 'viewerAgent', person: 'viewer' },
  'team agent with grants': { who: 'teamAgent' },
  'team agent without': { who: 'idleAgent' },
  'no member, with grants': { who: 'guest' },
  'no member, without': { who: 'stranger' },
  'unknown to the database': { who: 'nobody' },
  'no caller at all': { who: null },
};

/** One caller of each kind, for the tests whose rows are many. */
const KINDS = [
  'admin',
  "admin's board",
  'editor',
  "editor's agent",
  'viewer',
  'team agent with grants',
  'no member, with grants',
  'unknown to the database',
  'no caller at all',
];
const kinds = Object.fromEntries(KINDS.map((name) => [name, CALLERS[name] as Asker]));

/** Whom the statements that follow in the transaction are for, as withPrincipal sets it. */
const scope = (
  sql: postgres.ReservedSql | postgres.TransactionSql,
  asker: Asker,
  workspace = 'team',
) =>
  sql`select set_config('app.workspace_id', ${id(workspace)}, true),
             set_config('app.principal_id', ${asker.who === null ? '' : id(asker.who)}, true),
             set_config('app.acts_as', ${asker.who === null ? '' : id(asker.person ?? asker.who)}, true),
             set_config('app.board', ${asker.board ? 'on' : ''}, true)`;

let database: TestDatabase;
let admin: Sql; // policies do not apply
let app: Sql; // onebrain_app

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
  app = database.connect('app').$client;
  const names = `org team other near far admin editor viewer guest stranger nobody
                 adminAgent editorAgent viewerAgent teamAgent idleAgent`.split(/\s+/);
  for (const row of await admin`select name, md5(name)::uuid as id from unnest(${names}::text[]) name`)
    ids.set(row.name, row.id);
  await admin.unsafe(`
    insert into organizations (id, name, region) values (md5('org')::uuid, 'Kenso', 'eu');
    insert into workspaces (id, organization_id, name, slug)
      select md5(w)::uuid, md5('org')::uuid, w, w from unnest(array['team', 'other']) w;
    insert into principals (id, kind, email, display_name)
      select md5(p)::uuid, 'user', p || '@test', p
        from unnest(array['admin', 'editor', 'viewer', 'guest', 'stranger']) p;
    insert into principals (id, kind, display_name, workspace_id, owner_kind, owner_principal_id)
      select md5(a)::uuid, 'agent', a, md5('team')::uuid,
             case when person is null then 'workspace' else 'user' end, md5(person)::uuid
        from (values ('adminAgent', 'admin'), ('editorAgent', 'editor'), ('viewerAgent', 'viewer'),
                     ('teamAgent', null), ('idleAgent', null)) agents (a, person);
    -- In the other workspace the editor is an admin and the viewer an editor.
    insert into workspace_members (workspace_id, principal_id, role)
      select md5(w)::uuid, md5(p)::uuid, role
        from (values ('team', 'admin', 'admin'), ('team', 'editor', 'editor'), ('team', 'viewer', 'viewer'),
                     ('other', 'editor', 'admin'), ('other', 'viewer', 'editor')) m (w, p, role);
    insert into groups (id, workspace_id, name)
      select md5(g)::uuid, md5('team')::uuid, g from unnest(array['near', 'far']) g;
    insert into group_members (workspace_id, group_id, principal_id)
      select md5('team')::uuid, md5(g)::uuid, md5(p)::uuid
        from (values ('near', 'viewer'), ('near', 'guest'), ('far', 'editor'), ('far', 'teamAgent')) m (g, p);

    -- 440 nodes: 180 folders, each in one of the 30 before it, then 260 files. Folders 161 to 180 and
    -- files 421 to 440 are the other workspace's. Two folders in nine are restricted, so there are
    -- restricted ones under open ones and the reverse, and one node in 23 is deleted. Fixed, not random.
    insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, deleted_at)
    with recursive made as (
      select i, i <= 180 as folder, case when i > 160 and i <= 180 or i > 420 then 'other' else 'team' end as w,
             case when i <= 6 or i = 161 then null
                  when i <= 160 then i - 1 - abs(hashint4(i)::bigint) % least(i - 1, 30)
                  when i <= 180 then 161 + abs(hashint4(i)::bigint) % (i - 161)
                  when i <= 420 then 1 + abs(hashint4(i)::bigint) % 160
                  else 161 + abs(hashint4(i)::bigint) % 20 end as above
        from generate_series(1, 440) i),
    placed as (
      select m.*, '{}'::uuid[] as ancestors, 'n' || i as path from made m where above is null
      union all
      select m.*, p.ancestors || md5('n' || p.i)::uuid, p.path || '/n' || m.i
        from placed p join made m on m.above = p.i)
    select md5('n' || i)::uuid, md5(w)::uuid, md5('n' || above)::uuid, case when folder then 'folder' else 'file' end,
           'n' || i, path, ancestors, md5((array['admin', 'editor', 'viewer'])[1 + i % 3])::uuid, 'workspace',
           case when not folder then null when i % 9 in (2, 5) then 'restricted' else 'open' end,
           case when folder then 'inherit' end, case when i % 23 = 0 then now() end
      from placed;
    -- Each person's own me/, with a folder and a file in it: 441 to 443 the admin's, and so on. The
    -- last three are the viewer's in the other workspace.
    insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    select md5('n' || at)::uuid, md5(w)::uuid, case when part > 0 then md5('n' || at - 1)::uuid end,
           case when part = 2 then 'file' else 'folder' end, (array['me', 'own', 'x.md'])[part + 1],
           (array['me', 'me/own', 'me/own/x.md'])[part + 1],
           array(select md5('n' || at - part + k)::uuid from generate_series(0, part - 1) k), md5(p)::uuid,
           'private', case when part = 1 then 'restricted' when part = 0 then 'open' end,
           case when part < 2 then 'inherit' end
      from (values (441, 'team', 'admin'), (444, 'team', 'editor'), (447, 'team', 'viewer'),
                   (450, 'other', 'viewer')) o (first, w, p),
           generate_series(0, 2) part, lateral (select first + part as at) a;
    -- About 400 grants: on folders and files, to people, a team agent, someone who is no member and groups,
    -- and to an owned agent, which count for nobody.
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select md5('team')::uuid, md5('n' || node)::uuid, case when g in ('near', 'far') then 'group' else 'principal' end,
             md5(g)::uuid, (array['view', 'edit', 'manage'])[1 + abs(hashint4(k * 7)::bigint) % 3]
        from generate_series(0, 419) k,
             lateral (select (array['editor', 'viewer', 'teamAgent', 'guest', 'near', 'far', 'editorAgent'])[1 + k % 7] as g,
                             1 + abs(hashint4(k)::bigint) % 420 as node) at
       where not (node between 161 and 180)
      on conflict do nothing;

    -- Every node whoever asks: what the caller may not read is asked about as well.
    create function every_node() returns setof nodes language sql stable security definer
      set search_path = public, pg_temp as 'select * from nodes';
    -- What a statement of the caller's answers, or the error it ends with; it leaves nothing behind.
    create function tried(statement text) returns text language plpgsql volatile as $$
    declare
      answer text;
    begin
      execute statement into answer;
      raise exception using errcode = 'OBTRY', message = coalesce(answer, 'no row');
    exception when others then
      return sqlstate || ' ' || sqlerrm;
    end $$;`);
  await admin.unsafe(BEFORE.replace('function access_level(', 'function access_level_before('));
  await admin.unsafe(`
    grant execute on function access_level_before(uuid, uuid[], text, uuid, text, boolean),
                              every_node(), tried(text) to onebrain_app;
    analyze;`);
});
afterAll(() => database?.drop());

/**
 * Both rules over `rows`, whose columns are the rule's six arguments, for each of `callers` in each of
 * `workspaces`: how often they were asked and how each caller's answers split. They may not differ. One
 * connection asks it all, so the plan it made for the first caller answers for each one after.
 */
async function agree(rows: string, callers = kinds, workspaces = ['team']) {
  const connection = await app.reserve();
  const answers: Record<string, Record<string, number>> = {};
  let asked = 0;
  try {
    for (const workspace of workspaces) {
      for (const [name, asker] of Object.entries(callers)) {
        await connection`begin`;
        await scope(connection, asker, workspace);
        const levels = await connection.unsafe(`
          select now, before, count(*)::int as n
            from (select access_level(id, ancestors, visibility, owner, access, deleted) as now,
                         access_level_before(id, ancestors, visibility, owner, access, deleted) as before
                    from (${rows}) r (id, ancestors, visibility, owner, access, deleted)) both_rules
           group by 1, 2`);
        await connection`commit`;
        const differ = levels.filter((row) => row.now !== row.before);
        expect(differ, `${name} in ${workspace}`).toEqual([]);
        for (const row of levels) asked += row.n;
        if (workspace === 'team')
          answers[name] = Object.fromEntries(levels.map((row) => [row.now ?? 'none', row.n]));
      }
    }
  } finally {
    await connection`rollback`;
    connection.release();
  }
  return { asked, answers };
}

describe('the access rule', () => {
  it('keeps its plan: plpgsql, with plan_cache_mode = force_generic_plan', async () => {
    // In SQL Postgres plans the rule on every call. In plpgsql without the setting it does too once a
    // workspace has a few grants, and a statement over many rows then plans once a row.
    const [rule] = await admin.unsafe(RULE);
    expect(rule).toEqual(PLPGSQL);
  });

  it('gives every caller the level the SQL function gave on every node', async () => {
    const { asked, answers } = await agree(`select ${ARGS} from every_node() n`, CALLERS, [
      'team',
      'other',
    ]);
    expect(asked).toBe(452 * 2 * Object.keys(CALLERS).length);
    // The generated workspace asks all of the rule: each level is some caller's on some node.
    const levels = (name: string) => Object.keys(answers[name] ?? {}).sort();
    expect(levels('admin')).toEqual(['manage', 'none']);
    for (const name of ['editor', 'viewer', 'team agent with grants', 'no member, with grants'])
      expect(levels(name), name).toEqual(['edit', 'manage', 'none', 'view']);
    for (const name of [
      'team agent without',
      'no member, without',
      'unknown to the database',
      'no caller at all',
    ])
      expect(levels(name), name).toEqual(['none']);
  });

  it('gives the same with null in any of its arguments, and with fields no node has together', async () => {
    // Each of the 64 ways to leave arguments out, over every 30th node.
    const left = (bit: number, value: string) => `case when out & ${bit} = 0 then ${value} end`;
    const nulls = await agree(`
      select ${left(1, 'n.id')}, ${left(2, 'n.ancestors')}, ${left(4, 'n.visibility::text')},
             ${left(8, 'n.owner_principal_id')}, ${left(16, 'n.access::text')}, ${left(32, 'n.deleted_at is not null')}
        from (select *, row_number() over (order by id) as k from every_node()) n, generate_series(0, 63) out
       where k % 30 = 0`);
    expect(nulls.asked).toBe(64 * 15 * KINDS.length);
    // One node's id with another's ancestors, a third's owner, and every visibility, access and mark. In
    // half of them the node is its own ancestor.
    const mixed = await agree(`
      with n as (select *, row_number() over (order by id) as k from every_node())
      select a.id, case when a.k % 2 = 0 then b.ancestors || a.id else b.ancestors end, v, c.owner_principal_id, f, d
        from n a join n b on b.k = 1 + (a.k * 31) % 452 join n c on c.k = 1 + (a.k * 57) % 452,
             unnest(array['private', 'workspace', 'else']) v, unnest(array['open', 'restricted', 'else']) f,
             unnest(array[true, false]) d
       where a.k % 30 < 2`);
    expect(mixed.asked).toBe(31 * 18 * KINDS.length);
  });

  it('refuses to answer without a workspace, as before', async () => {
    for (const rule of ['access_level', 'access_level_before']) {
      await expect(
        app.unsafe(`select ${rule}(null, null, null, null, null, null)`),
      ).rejects.toMatchObject({ code: 'OB001' });
    }
  });

  it('gives a row that is being written the level it gave, and the policies the same say', async () => {
    const level = (rule: string) => `coalesce(${rule}(${ARGS}), 'none')`;
    const levels = `returning ${level('access_level')} || ' ' || ${level('access_level_before')}`;
    /** What a caller of each kind gets from writes under and to every 30th folder and file, and in their me/. */
    const writes = async () => {
      const got: Record<string, string[]> = {};
      for (const [name, asker] of Object.entries(kinds)) {
        got[name] = await app.begin(async (sql) => {
          await scope(sql, asker);
          const rows = await sql.unsafe(`
            with n as (select n.*, row_number() over (order by n.path, n.id) as k from every_node() n
                        where n.workspace_id = app_workspace_id()),
            at as (select id, kind, path, ancestors || id as below, visibility from n where k % 30 = 0 or visibility = 'private' and name <> 'own'
                   union all select null, 'folder', null, '{}', 'workspace'
                   union all select null, 'folder', null, '{}', 'private'),
            statements as (
              select path, visibility, 1 as part, format(
                'insert into nodes as n (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
                 values (app_workspace_id(), %L, %L, %L, %L, %L, coalesce(app_acts_as(), md5(''admin'')::uuid), %L, %L, %L) ${levels.replaceAll("'", "''")}',
                at.id, made.kind, made.name, coalesce(path || '/', '') || made.name, below, visibility, made.access,
                case when made.access is not null then 'inherit' end) as statement
                from at, lateral (values ('file', 'new.md', null), ('folder', 'new', 'restricted'), ('folder', 'me', 'open')) made (kind, name, access)
               where at.kind = 'folder'
              union all
              select path, visibility, 2, format('update nodes n set %s where id = %L ${levels.replaceAll("'", "''")}', change, id)
                from at, unnest(array['updated_at = now()', 'deleted_at = now()', 'access = ''restricted''', 'visibility = ''workspace'', path = name']) change
               where id is not null)
            select tried(statement) as got from statements order by path, visibility, part, statement`);
          return rows.map((row) => row.got as string);
        });
      }
      return got;
    };
    const [shipped] = await admin`
      select pg_get_functiondef('access_level(uuid, uuid[], text, uuid, text, boolean)'::regprocedure) as text`;
    const now = await writes();
    await admin.unsafe(BEFORE);
    let before: typeof now;
    try {
      expect((await admin.unsafe(RULE))[0]?.language).toBe('sql');
      before = await writes();
    } finally {
      await admin.unsafe(shipped?.text);
    }
    expect((await admin.unsafe(RULE))[0]).toEqual(PLPGSQL);
    expect(now).toEqual(before);

    const all = Object.values(now).flat();
    // A write that went through says the level twice, once from each rule; none for a node it deleted.
    const through = all.filter((got) => got.startsWith('OBTRY ') && got !== 'OBTRY no row');
    for (const got of through) expect(got).toMatch(/^OBTRY (\w+) \1$/);
    for (const level of ['manage', 'edit', 'none'])
      expect(through).toContain(`OBTRY ${level} ${level}`);
    const refused = all.filter((got) =>
      got.startsWith('42501 new row violates row-level security'),
    );
    expect(through.length).toBeGreaterThan(100);
    expect(refused.length).toBeGreaterThan(100);
  }, 120_000);
});

describe('in one transaction, on a connection that has the plan', () => {
  it('the answer follows a role, a grant, a group, a folder and the caller', async () => {
    const undone = new Error('undone');
    const run = admin.begin(async (sql) => {
      // open/ and shut/ (restricted), and a file in open/.
      const [made] = await sql`
        with top as (
          insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
          select ${id('team')}, 'folder', name, name, ${id('admin')}, 'workspace', access, 'inherit'
            from (values ('open', 'open'), ('shut', 'restricted')) f (name, access) returning id, name),
        file as (
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
          select ${id('team')}, id, 'file', 'a.md', 'open/a.md', array[id], ${id('admin')}, 'workspace'
            from top where name = 'open' returning id)
        select (select id from top where name = 'open') as open, (select id from top where name = 'shut') as shut,
               (select id from file) as file`;
      const { open, shut, file } = made as unknown as Record<'open' | 'shut' | 'file', string>;
      const level = async () => {
        const [n] = await sql.unsafe(`
          select access_level(${ARGS}) as now, access_level_before(${ARGS}) as before, node_access(n.id) as node
            from nodes n where n.id = '${file}'`);
        return n;
      };
      const says = async (what: string, expected: string | null) =>
        expect(await level(), what).toEqual({ now: expected, before: expected, node: expected });
      const editor = { who: 'editor' };
      const role = (to: string) =>
        sql`update workspace_members set role = ${to}
             where workspace_id = ${id('team')} and principal_id = ${id('editor')}`;
      const access = (to: string) => sql`update nodes set access = ${to} where id = ${open}`;
      const grant = (kind: string, to: string, node: string, as: string) =>
        sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
            values (${id('team')}, ${node}, ${kind}, ${id(to)}, ${as})`;
      const deleted = (at: string | null) =>
        sql`update nodes set deleted_at = ${at}::timestamptz where id = ${open}`;

      await scope(sql, editor);
      for (let time = 0; time < 8; time++) await says(`call ${time + 1}`, 'edit');

      await role('viewer');
      await says('a viewer now', 'view');
      await role('admin');
      await says('an admin now', 'manage');
      await scope(sql, { ...editor, board: true });
      await says("that admin's board", 'edit');
      await scope(sql, editor);
      await role('editor');
      await says('an editor again', 'edit');

      await access('restricted');
      await says('the folder is restricted', null);
      await grant('principal', 'editor', open, 'view');
      await says('a grant on the folder', 'view');
      await sql`update grants set role = 'manage' where node_id = ${open}`;
      await says('the grant gives more', 'manage');
      await sql`delete from grants where node_id = ${open}`;
      await says('the grant is gone', null);
      await grant('group', 'near', file, 'edit');
      await says("a grant to a group that is not the caller's", null);
      await sql`insert into group_members (workspace_id, group_id, principal_id)
                values (${id('team')}, ${id('near')}, ${id('editor')})`;
      await says('the caller joins the group', 'edit');
      await sql`delete from group_members where group_id = ${id('near')} and principal_id = ${id('editor')}`;
      await says('and leaves it', null);
      await sql
        .savepoint(async (inner) => {
          await inner`delete from grants where node_id = ${file}`;
          await inner`update nodes set access = 'open' where id = ${open}`;
          await says('open, inside a savepoint', 'edit');
          throw undone;
        })
        .catch((error) => expect(error).toBe(undone));
      await says('the savepoint is undone', null);
      await access('open');
      await says('the folder is open again', 'edit');

      const move = (to: string, path: string) =>
        sql`update nodes set parent_id = ${to}, ancestors = ${`{${to}}`}::uuid[], path = ${path} where id = ${file}`;
      await move(shut, 'shut/a.md');
      await says('moved into a restricted folder', null);
      await move(open, 'open/a.md');
      await says('moved back', 'edit');
      await deleted('2026-12-28');
      await says('its folder is deleted', null);
      await deleted(null);
      await says('its folder is restored', 'edit');

      for (const [name, expected] of [
        ['admin', 'manage'],
        ['no member, without', null],
        ['viewer', 'edit'], // the group's grant
        ["editor's agent", 'edit'],
        ['no caller at all', null],
        ["admin's board", 'edit'],
        ['admin', 'manage'],
      ] as const) {
        await scope(sql, CALLERS[name] as Asker);
        await says(name, expected);
      }
      await scope(sql, editor, 'other'); // an admin there, of none of this one's nodes
      expect((await level())?.node).toBeNull();
      await scope(sql, editor);
      await sql`delete from workspace_members where principal_id = ${id('editor')} and workspace_id = ${id('team')}`;
      await says('no member any more', null);
      throw undone;
    });
    await expect(run).rejects.toBe(undone);
  });

  it('every answer follows a change of many nodes, roles and grants', async () => {
    const undone = new Error('undone');
    const run = admin.begin(async (sql) => {
      const all = async () => {
        const seen: Record<string, number> = {};
        for (const [name, asker] of Object.entries(kinds)) {
          await scope(sql, asker);
          const [row] = await sql.unsafe(`
            select count(*) filter (where now is distinct from before)::int as differ, count(now)::int as readable
              from (select access_level(${ARGS}) as now, access_level_before(${ARGS}) as before
                      from nodes n) both_rules`);
          expect(row?.differ, name).toBe(0);
          seen[name] = row?.readable;
        }
        return seen;
      };
      const before = await all();
      // What was deleted is restored and other nodes are deleted, folders open and shut, roles turn
      // around, and a third of the grants goes to someone else.
      await sql`update nodes set deleted_at = case when deleted_at is null and path like '%7' then now() end`;
      await sql`update nodes set access = case access when 'open' then 'restricted' else 'open' end
                 where access is not null and path like '%3'`;
      await sql`update workspace_members set role = case role when 'admin' then 'viewer' when 'viewer' then 'editor' else 'admin' end`;
      await sql`delete from grants where role = 'view'`;
      await sql`update grants set role = 'view' where role = 'edit'`;
      const after = await all();
      for (const name of ['admin', 'editor', 'viewer', 'team agent with grants'])
        expect(after[name], name).not.toBe(before[name]);
      throw undone;
    });
    await expect(run).rejects.toBe(undone);
  });

  it("a grant that names another workspace's group gives what it gave", async () => {
    // Nothing in the database stops such a grant: grantee_id has no foreign key. The two groups have the
    // same members, and only their workspace differs.
    const undone = new Error('undone');
    const members = ['viewer', 'guest', 'stranger', 'idleAgent'];
    const run = admin.begin(async (sql) => {
      const groups = await sql`
        insert into groups (workspace_id, name) values (${id('other')}, 'away'), (${id('team')}, 'here')
        returning id, name`;
      const group = (name: string): string => groups.find((row) => row.name === name)?.id;
      await sql`insert into group_members (workspace_id, group_id, principal_id)
                select g.workspace_id, g.id, md5(p)::uuid from groups g, unnest(${members}::text[]) p
                 where g.name in ('away', 'here')`;
      /** Each member's level on every node, asked in the workspace of the grants. */
      const all = async () => {
        const levels: Record<string, string[]> = {};
        for (const who of members) {
          await scope(sql, { who });
          const rows = await sql.unsafe(`
            select n.path, access_level(${ARGS}) as now, access_level_before(${ARGS}) as before
              from nodes n order by n.workspace_id, n.path, n.id`);
          expect(rows.length).toBe(452);
          expect(
            rows.filter((row) => row.now !== row.before),
            who,
          ).toEqual([]);
          levels[who] = rows.map((row) => row.now);
        }
        return levels;
      };
      const without = await all();
      await sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
                select workspace_id, id, 'group', ${group('away')}, 'manage' from nodes
                 where workspace_id = ${id('team')}`;
      expect(await all()).toEqual(without);
      // The same grants to the group of their own workspace count for each of them.
      await sql`update grants set grantee_id = ${group('here')} where grantee_id = ${group('away')}`;
      const here = await all();
      for (const who of members) expect(here[who], who).not.toEqual(without[who]);
      throw undone;
    });
    await expect(run).rejects.toBe(undone);
  });
});

describe('the deploy that changes it', () => {
  it('replaces the function in place, touches no policy, and a second one changes nothing', async () => {
    const deployed = await createTestDatabase();
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const sql = deployed.connect('admin').$client;
      /** What the runs since the last look did with the sql/ files. */
      const ran = () => {
        const lines = logged.mock.calls.map(([line]) => String(line));
        logged.mockClear();
        return lines.flatMap((line) => {
          if (line.includes('not running them again')) return ['skipped'];
          return line.includes('Ran the sql/ files') ? [`made: ${JSON.parse(line).made}`] : [];
        });
      };
      /** All that may not change: by oid, and by the transaction that last wrote its row. */
      const kept = async () => ({
        rule: await sql`
          select p.oid::int as oid, p.proowner::regrole::text as owner, p.proacl::text as grants,
                 obj_description(p.oid, 'pg_proc') as comment, p.prosecdef as definer, p.provolatile as volatility,
                 p.proparallel as parallel, p.proisstrict as strict, p.prorettype::regtype::text as returns,
                 pg_get_function_arguments(p.oid) as arguments
            from pg_proc p where p.proname = 'access_level'`,
        policies: await sql`
          select oid::int as oid, polrelid::regclass::text as on, polname as name, xmin::text as written,
                 pg_get_expr(polqual, polrelid) as using, pg_get_expr(polwithcheck, polrelid) as checks
            from pg_policy order by oid`,
        triggers:
          await sql`select oid::int as oid, xmin::text as written from pg_trigger order by oid`,
        uses: await sql`
          select classid::regclass::text as class, objid::int as oid from pg_depend
           where refobjid = 'access_level(uuid, uuid[], text, uuid, text, boolean)'::regprocedure order by 1, 2`,
      });
      const written = async () =>
        (await sql`select xmin::text as xmin from pg_proc where proname = 'access_level'`)[0]?.xmin;

      // As a server has it before this deploy: main's function, and a hash of other files.
      await sql.unsafe(`${BEFORE}
        comment on function access_level(uuid, uuid[], text, uuid, text, boolean) is 'an operator''s note';
        update onebrain_deploy.sql_files set hash = 'the files before';`);
      expect((await sql.unsafe(RULE))[0]).toEqual({
        language: 'sql',
        settings: ['search_path=public, pg_temp'],
      });
      const before = await kept();
      expect(before.rule).toMatchObject([
        { owner: 'onebrain_owner', comment: "an operator's note", definer: true, volatility: 's' },
      ]);
      expect(before.rule[0]?.grants).toContain('onebrain_app=X/onebrain_owner');
      expect(before.policies.length).toBeGreaterThan(100);
      const naming = before.policies.filter((policy) => policy.using?.includes('access_level('));
      expect(naming.map((policy) => policy.name)).toEqual(['nodes_app']);
      expect(before.uses).toContainEqual({ class: 'pg_policy', oid: naming[0]?.oid });

      await runMigrations(deployed.url);
      expect(ran()).toEqual(['made: ']); // the files ran, and made no policy and no trigger
      expect((await sql.unsafe(RULE))[0]).toEqual(PLPGSQL);
      expect(await kept()).toEqual(before);

      const once = await written();
      await runMigrations(deployed.url);
      expect(ran()).toEqual(['skipped']);
      expect(await written()).toBe(once);
      expect(await kept()).toEqual(before);
    } finally {
      logged.mockRestore();
      await deployed.drop();
    }
  });
});
