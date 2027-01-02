// packages/db/sql/102-readable-once.sql: the readable set computed another way and once for each
// statement, the nodes policy's second branch asked only for new rows, and the two definer reads
// (node_at, node_details). Each must show a caller exactly what 30-access.sql's rules show them.
import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Name = 'admin' | 'a' | 'b' | 'v' | 'out' | 'aClaude' | 'ciBot';
const NAMES: Name[] = ['admin', 'a', 'b', 'v', 'out', 'aClaude', 'ciBot'];
let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws: string;
let other: string; // a second workspace of the same organization
const who = {} as Record<Name, string>;
const node: Record<string, string> = {};
const nodeId = (path: string): string => node[path] ?? 'missing node';
const owners: Partial<Record<Name, Name>> = { aClaude: 'a' };

const settings = (sql: postgres.TransactionSql, name: Name, workspace: string) =>
  sql`select set_config('app.workspace_id', ${workspace}, true),
             set_config('app.principal_id', ${who[name]}, true),
             set_config('app.acts_as', ${who[owners[name] ?? name]}, true)`;

/** Runs fn as onebrain_app with the settings withPrincipal sets for this principal. */
function as<T>(name: Name, fn: (sql: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return app.begin(async (sql) => {
    await settings(sql, name, ws);
    return fn(sql);
  }) as Promise<T>;
}
const paths = async (sql: postgres.TransactionSql) =>
  (await sql`select path from nodes order by path, id`).map((r) => r.path as string);
const readable = (name: Name) => as(name, paths);
/** Rolls the transaction back once fn is done: what it wrote is gone. */
async function undone(name: Name, fn: (sql: postgres.TransactionSql) => Promise<void>) {
  const done = new Error('undone');
  await expect(
    as(name, async (sql) => {
      await fn(sql);
      throw done;
    }),
  ).rejects.toBe(done);
}

async function addNode(
  path: string,
  opts: {
    access?: 'restricted';
    owner?: Name;
    private?: boolean;
    deleted?: boolean;
    workspace?: string;
    key?: string;
  } = {},
) {
  const parts = path.split('/');
  const key = (p: string) => (opts.key ? `${opts.key}:${p}` : p);
  const ancestors = parts.slice(0, -1).map((_, i) => node[key(parts.slice(0, i + 1).join('/'))]);
  const kind = path.endsWith('.md') ? 'file' : 'folder';
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${opts.workspace ?? ws}, ${ancestors.at(-1) ?? null}, ${kind}, ${parts.at(-1) ?? path}, ${path}, ${`{${ancestors.join(',')}}`}::uuid[],
            ${who[opts.owner ?? 'admin']}, ${opts.private ? 'private' : 'workspace'}, ${kind === 'folder' ? (opts.access ?? 'open') : null},
            ${kind === 'folder' ? 'inherit' : null}, case when ${opts.deleted === true} then now() end)
    returning id`;
  node[key(path)] = row?.id;
}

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
  const people = [
    ['admin', 'admin'],
    ['a', 'editor'],
    ['b', 'editor'],
    ['v', 'viewer'],
    ['out', null],
  ] as const;
  for (const [name, role] of people) {
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    who[name] = person?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who[name]}, ${role})`;
    }
  }
  // In the second workspace only the admin and v are members.
  await seed`insert into workspace_members (workspace_id, principal_id, role)
             values (${other}, ${who.admin}, 'admin'), (${other}, ${who.v}, 'viewer')`;
  for (const [name, owner] of [
    ['aClaude', 'a'],
    ['ciBot', null],
  ] as const) {
    const [agent] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner ? who[owner] : null}) returning id`;
    who[name] = agent?.id;
  }
  const [team] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'acme-team') returning id`;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team?.id}, ${who.a})`;
  await addNode('clients');
  await addNode('clients/acme', { access: 'restricted' });
  await addNode('clients/acme/overview.md');
  await addNode('clients/acme/deals', { access: 'restricted' });
  await addNode('clients/acme/deals/one.md');
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('me', { owner: 'a', private: true });
  await addNode('me/notes.md', { owner: 'a', private: true });
  await addNode('me', { owner: 'b', private: true, key: 'b' });
  await addNode('me/notes.md', { owner: 'b', private: true, key: 'b' });
  await addNode('ops', { access: 'restricted' });
  await addNode('ops/runbook.md');
  await addNode('old', { deleted: true });
  await addNode('old/x.md');
  await addNode('notes', { workspace: other, key: 'two' });
  await addNode('notes/two.md', { workspace: other, key: 'two' });
  await addNode('vault', { workspace: other, key: 'two', access: 'restricted' });
  await addNode('vault/key.md', { workspace: other, key: 'two' });
  const grant = (path: string, kind: string, grantee: string, role: string) =>
    seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${nodeId(path)}, ${kind}, ${grantee}, ${role})`;
  await grant('clients/acme', 'group', team?.id, 'edit');
  await grant('ops', 'principal', who.ciBot, 'view');
  await grant('ops/runbook.md', 'principal', who.b, 'edit');
  await grant('clients/acme/deals/one.md', 'principal', who.v, 'view');
  await seed`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
    select ${ws}, n.id, 1, '\\x00'::bytea, 'h', 'create', ${who.admin}, 'rest', length(n.path)
      from nodes n where n.workspace_id = ${ws} and n.kind = 'file'`;
  await seed`update nodes set current_version = 1 where workspace_id = ${ws} and kind = 'file'`;

  // The set as 30-access.sql computes it, under another name: what the new one is held to.
  const access = readFileSync(new URL('../sql/30-access.sql', import.meta.url), 'utf8');
  const old = /create or replace function readable_node_ids\(\)[\s\S]*?\$\$;/.exec(access)?.[0];
  if (!old?.includes('cross join lateral')) throw new Error('30-access.sql has changed shape');
  await seed.unsafe(old.replace('readable_node_ids()', 'readable_node_ids_30()'));
  await seed`grant execute on function readable_node_ids_30() to onebrain_app`;
});
afterAll(async () => {
  await database?.drop(); // closes both pools, then drops the database
});

describe('the readable set', () => {
  it('is the set 30-access.sql computes, for every caller in both workspaces', async () => {
    const sorted = (fn: string) =>
      `(select coalesce(array_agg(x order by x), '{}') from unnest(${fn}()) x)`;
    for (const name of NAMES) {
      for (const workspace of [ws, other]) {
        await app.begin(async (sql) => {
          await settings(sql, name, workspace);
          // Kept: the first call computes, the second reads it back.
          const [kept] = await sql.unsafe(`
            select ${sorted('readable_node_ids_30')} as old, ${sorted('readable_node_ids')} as first,
                   ${sorted('readable_node_ids')} as again`);
          expect(kept?.first, name).toEqual(kept?.old);
          expect(kept?.again, name).toEqual(kept?.old);
          // With a transaction id the same set (kept until the transaction changes access:
          // readable-after-write.test.ts).
          await sql`select pg_current_xact_id()`;
          const [direct] = await sql.unsafe(`
            select ${sorted('readable_node_ids_30')} as old, ${sorted('readable_node_ids')} as now`);
          expect(direct?.now, name).toEqual(direct?.old);
        });
      }
    }
  });

  it("opens nothing by a grant that names another workspace's group", async () => {
    // Nothing in the database stops such a grant: grants.grantee_id has no foreign key. The two groups
    // have the same members, so only the workspace they are in tells them apart.
    const members: Name[] = ['v', 'b', 'out', 'ciBot'];
    const all = `{${Object.values(node).join(',')}}`;
    const made = await seed`
      insert into groups (workspace_id, name) values (${other}, 'away'), (${ws}, 'here') returning id, name`;
    const group = (name: string): string => made.find((row) => row.name === name)?.id;
    const groups = made.map((row) => row.id as string);
    const share = (name: string) => seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select ${ws}, id, 'group', ${group(name)}, 'manage' from nodes where id in ${seed([nodeId('ops'), nodeId('clients')])}`;
    /** What each member gets: the set, the level on every node, and the rows two policies show. */
    const told = async () => {
      const seen: Partial<Record<Name, { set: string[]; levels: string[]; rows: string[] }>> = {};
      for (const name of members) {
        seen[name] = await as(name, async (sql) => {
          const set = await sql`
            select n.path from unnest(readable_node_ids()) x join nodes n on n.id = x order by 1`;
          const levels = await sql`
            select id || ' ' || level as at from node_facts(${all}::uuid[]) order by 1`;
          const versions = await sql`select node_id from file_versions order by 1`;
          return {
            set: set.map((row) => row.path),
            levels: levels.map((row) => row.at),
            rows: [...(await paths(sql)), ...versions.map((row) => row.node_id as string)],
          };
        });
      }
      return seen;
    };
    try {
      await seed`
        insert into group_members (workspace_id, group_id, principal_id)
        select g.workspace_id, g.id, p from groups g, unnest(${members.map((name) => who[name])}::uuid[]) p
         where g.id in ${seed(groups)}`;
      const without = await told();
      await share('away');
      expect(await told()).toEqual(without);
      // The same grants to the group of this workspace count for each of them.
      await share('here');
      const here = await told();
      for (const name of members) {
        expect(here[name]?.set, name).toEqual(
          expect.arrayContaining(['clients/acme/overview.md', 'ops', 'ops/runbook.md']),
        );
        expect(here[name]?.levels, name).toContain(`${nodeId('ops/runbook.md')} manage`);
        expect(here[name]?.rows, name).toContain(nodeId('ops/runbook.md'));
      }
    } finally {
      await seed`delete from grants where grantee_id in ${seed(groups)}`;
      await seed`delete from groups where id in ${seed(groups)}`; // their members go with them
    }
  });

  it('leaves the function that computes to the one that keeps', async () => {
    await expect(as('admin', (sql) => sql`select readable_node_ids_now()`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('shows each caller the rows it showed before', async () => {
    expect(await readable('v')).toEqual([
      'clients',
      'clients/acme/deals/one.md', // a grant on a file inside two restricted folders
      'notes',
      'notes/team.md',
    ]);
    expect(await readable('b')).toEqual([
      'clients',
      'me',
      'me/notes.md',
      'notes',
      'notes/team.md',
      'ops/runbook.md',
    ]);
    expect(await readable('ciBot')).toEqual(['ops', 'ops/runbook.md']);
    expect(await readable('out')).toEqual([]);
    const admin = await readable('admin');
    expect(admin).not.toContain('me'); // nobody's private folder
    expect(admin).not.toContain('old');
    expect(admin).not.toContain('old/x.md'); // under a deleted folder
    expect(admin).not.toContain('notes/two.md'); // the other workspace
    expect(admin).toContain('clients/acme/deals/one.md');
  });

  // Since DEV-35560 the key is the set's name: the caller, what works the set out, and the changes to
  // access the statement sees, where it was the snapshot (440-readable-until-access-changes.sql,
  // readable-kept.test.ts).
  it('keeps the set for the statements of one snapshot and says where', async () => {
    await as('v', async (sql) => {
      // One statement, three reads of the set: one computation.
      const [row] = await sql`
        select (select count(*)::int from nodes) as nodes,
               (select count(*)::int from file_versions) as versions,
               cardinality(readable_node_ids()) as ids,
               (select count(*)::int from pg_cursors where name = 'readable_node_ids_sorted') as kept,
               current_setting('app.readable_sorted_key', true) like 'kept ' || ${ws} || ' ' || ${who.v} || ' %' as keyed`;
      expect(row).toEqual({ nodes: 4, versions: 2, ids: 4, kept: 1, keyed: true });
    });
  });

  it('hides a row from the next statement of an open transaction once another commits a change', async () => {
    const changes: [Name, string, string[], () => Promise<unknown>, () => Promise<unknown>][] = [
      [
        'v',
        'a folder is restricted',
        ['notes', 'notes/team.md'],
        () => seed`update nodes set access = 'restricted' where id = ${nodeId('notes')}`,
        () => seed`update nodes set access = 'open' where id = ${nodeId('notes')}`,
      ],
      [
        'v',
        'a folder is deleted',
        ['notes', 'notes/team.md'],
        () => seed`update nodes set deleted_at = now() where id = ${nodeId('notes')}`,
        () => seed`update nodes set deleted_at = null where id = ${nodeId('notes')}`,
      ],
      [
        'b',
        'a grant is taken back',
        ['ops/runbook.md'],
        () =>
          seed`delete from grants where node_id = ${nodeId('ops/runbook.md')} and grantee_id = ${who.b}`,
        () => seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
                   values (${ws}, ${nodeId('ops/runbook.md')}, 'principal', ${who.b}, 'edit')`,
      ],
      [
        'aClaude',
        'a person leaves the group that held the grant',
        [
          'clients/acme',
          'clients/acme/deals',
          'clients/acme/deals/one.md',
          'clients/acme/overview.md',
        ],
        () => seed`delete from group_members where principal_id = ${who.a}`,
        () => seed`insert into group_members (workspace_id, group_id, principal_id)
                   select ${ws}, id, ${who.a} from groups where workspace_id = ${ws}`,
      ],
      [
        'v',
        'a member is removed',
        ['clients', 'notes', 'notes/team.md'],
        () =>
          seed`delete from workspace_members where workspace_id = ${ws} and principal_id = ${who.v}`,
        () => seed`insert into workspace_members (workspace_id, principal_id, role)
                   values (${ws}, ${who.v}, 'viewer')`,
      ],
    ];
    for (const [name, what, hidden, change, restore] of changes) {
      await as(name, async (sql) => {
        const before = await paths(sql);
        for (const path of hidden) expect(before, what).toContain(path);
        await change();
        try {
          const after = await paths(sql);
          for (const path of hidden) expect(after, what).not.toContain(path);
          expect(after, what).toEqual(before.filter((path) => !hidden.includes(path)));
          // The versions hang off the same set.
          const versions = await sql`
            select n.path from file_versions fv join nodes n on n.id = fv.node_id`;
          for (const row of versions) expect(hidden, what).not.toContain(row.path);
        } finally {
          await restore();
        }
        expect(await paths(sql), what).toEqual(before);
      });
    }
  });

  it("never answers one caller with another's set in the same transaction", async () => {
    await app.begin(async (sql) => {
      await settings(sql, 'admin', ws);
      const admin = await paths(sql);
      expect(admin).toContain('ops/runbook.md');
      await settings(sql, 'v', ws);
      expect(await paths(sql)).toEqual([
        'clients',
        'clients/acme/deals/one.md',
        'notes',
        'notes/team.md',
      ]);
      await settings(sql, 'v', other);
      expect(await paths(sql)).toEqual(['notes', 'notes/two.md']); // a viewer there: not the vault
      await settings(sql, 'out', ws);
      expect(await paths(sql)).toEqual([]);
      await settings(sql, 'admin', ws);
      expect(await paths(sql)).toEqual(admin);
    });
  });

  it('computes again after the transaction writes: its own new row is there, its deleted one is not', async () => {
    await undone('a', async (sql) => {
      const before = await paths(sql);
      const [made] = await sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
        values (${ws}, ${nodeId('clients/acme')}, 'file', 'plan.md', 'clients/acme/plan.md',
                ${`{${nodeId('clients')},${nodeId('clients/acme')}}`}::uuid[], ${who.a}, 'workspace')
        returning id, path`;
      expect(made?.path).toBe('clients/acme/plan.md');
      expect(await paths(sql)).toEqual([...before, 'clients/acme/plan.md'].sort());
      const [held] = await sql`select ${made?.id}::uuid = any (readable_node_ids()) as held`;
      expect(held?.held).toBe(true);
      const gone = await sql`
        update nodes set deleted_at = now() where id = ${made?.id} returning path`;
      expect(gone).toHaveLength(1);
      expect(await paths(sql)).toEqual(before);
    });
    expect(await readable('a')).not.toContain('clients/acme/plan.md');
  });

  it('is right after a rollback to a savepoint, whichever side of it computed', async () => {
    await as('v', async (sql) => {
      const before = await paths(sql);
      const failed = new Error('back to the savepoint');
      // Computed inside the savepoint, under a change another transaction made, then rolled back.
      await expect(
        sql.savepoint(async (inner) => {
          await seed`update nodes set access = 'restricted' where id = ${nodeId('notes')}`;
          expect(await paths(inner)).toEqual(['clients', 'clients/acme/deals/one.md']);
          throw failed;
        }),
      ).rejects.toBe(failed);
      try {
        expect(await paths(sql)).toEqual(['clients', 'clients/acme/deals/one.md']);
      } finally {
        await seed`update nodes set access = 'open' where id = ${nodeId('notes')}`;
      }
      expect(await paths(sql)).toEqual(before);
      // Computed inside a savepoint that is kept.
      await sql.savepoint(async (inner) => {
        expect(await paths(inner)).toEqual(before);
      });
      expect(await paths(sql)).toEqual(before);
    });
  });
});

describe('the nodes policy, second branch', () => {
  it('still hides a stored row outside the set, whenever it says it was created', async () => {
    const made = await seed`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy, created_at)
      values (${ws}, 'folder', 'later', 'later', ${who.admin}, 'workspace', 'restricted', 'inherit', now() + interval '1 hour'),
             (${ws}, 'folder', 'earlier', 'earlier', ${who.admin}, 'workspace', 'restricted', 'inherit', now() - interval '1 hour'),
             (${other}, 'folder', 'elsewhere', 'elsewhere', ${who.admin}, 'workspace', 'open', 'inherit', now() + interval '1 hour')
      returning id`;
    try {
      for (const name of ['v', 'b', 'ciBot', 'out'] as const) {
        const seen = await readable(name);
        for (const path of ['later', 'earlier', 'elsewhere']) {
          expect(seen, name).not.toContain(path);
        }
      }
      expect(await readable('admin')).toEqual(expect.arrayContaining(['later', 'earlier']));
      expect(await readable('admin')).not.toContain('elsewhere');
    } finally {
      await seed`delete from nodes where id in ${seed(made.map((row) => row.id))}`;
    }
  });

  it('lets a writer read back the row a statement inserts, and refuses where they cannot write', async () => {
    await undone('a', async (sql) => {
      const rows = await sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
        values (${ws}, ${nodeId('notes')}, 'file', 'new.md', 'notes/new.md', ${`{${nodeId('notes')}}`}::uuid[], ${who.a}, 'workspace')
        returning path`;
      expect(rows.map((row) => row.path)).toEqual(['notes/new.md']);
    });
    await expect(
      as(
        'v',
        (sql) => sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
        values (${ws}, ${nodeId('ops')}, 'file', 'new.md', 'ops/new.md', ${`{${nodeId('ops')}}`}::uuid[], ${who.v}, 'workspace')
        returning path`,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('refuses to read back a row inserted with a created_at before the transaction began', async () => {
    const insert = (returning: boolean) =>
      as('a', async (sql) => {
        const rows = await sql`
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, created_at)
          values (${ws}, ${nodeId('notes')}, 'file', 'dated.md', 'notes/dated.md', ${`{${nodeId('notes')}}`}::uuid[], ${who.a}, 'workspace', now() - interval '1 day')
          ${returning ? sql`returning path` : sql``}`;
        throw new Error(`inserted ${rows.length}`);
      });
    // Nothing writes such a row. If something starts to, it is told, not shown less.
    await expect(insert(true)).rejects.toThrow(/row-level security/);
    await expect(insert(false)).rejects.toThrow('inserted 0');
  });
});

describe('node_at', () => {
  it('gives every caller the node the policy shows at each path, and no other', async () => {
    const all = [
      ...new Set(Object.keys(node).map((key) => key.replace(/^[a-z]+:/, ''))),
      'nowhere',
      'clients/acme/deals/nowhere.md',
    ];
    for (const name of NAMES) {
      for (const workspace of [ws, other]) {
        await app.begin(async (sql) => {
          await settings(sql, name, workspace);
          for (const path of all) {
            const isPrivate = path === 'me' || path.startsWith('me/');
            const through = await sql`
              select id from nodes
               where path = ${path} and deleted_at is null
                 and case when ${isPrivate} then visibility = 'private' and owner_principal_id = ${who[owners[name] ?? name]}
                          else visibility = 'workspace' end`;
            const direct = await sql`select id, workspace_id from node_at(${path}, ${isPrivate})`;
            expect(
              direct.map((row) => row.id),
              `${name} ${path}`,
            ).toEqual(through.map((row) => row.id));
            for (const row of direct) expect(row.workspace_id).toBe(workspace);
          }
        });
      }
    }
  });

  it('gives no row for what a caller must not see', async () => {
    const at = (name: Name, path: string, isPrivate = false, workspace = ws) =>
      app.begin(async (sql) => {
        await settings(sql, name, workspace);
        return (await sql`select id from node_at(${path}, ${isPrivate})`).map((row) => row.id);
      });
    expect(await at('v', 'ops')).toEqual([]); // restricted
    expect(await at('v', 'ops/runbook.md')).toEqual([]); // under a restricted folder
    expect(await at('v', 'clients/acme')).toEqual([]);
    expect(await at('v', 'clients/acme/deals/one.md')).toEqual([
      nodeId('clients/acme/deals/one.md'),
    ]);
    expect(await at('admin', 'old')).toEqual([]); // deleted
    expect(await at('admin', 'old/x.md')).toEqual([]); // under a deleted folder
    expect(await at('admin', 'me', true)).toEqual([]); // nobody's private folder but the owner's
    expect(await at('admin', 'me', false)).toEqual([]);
    expect(await at('b', 'me', true)).toEqual([nodeId('b:me')]);
    expect(await at('b', 'me/notes.md', true)).toEqual([nodeId('b:me/notes.md')]); // never a's
    expect(await at('aClaude', 'me/notes.md', true)).toEqual([nodeId('me/notes.md')]);
    expect(await at('ciBot', 'me', true)).toEqual([]);
    expect(await at('out', 'notes')).toEqual([]); // not a member
    expect(await at('admin', 'notes/two.md')).toEqual([]); // the other workspace's
    expect(await at('admin', 'notes/two.md', false, other)).toEqual([nodeId('two:notes/two.md')]);
    expect(await at('v', 'vault/key.md', false, other)).toEqual([]);
    expect(await at('b', 'notes', false, other)).toEqual([]); // not a member there
  });
});

describe('node_details', () => {
  it('gives every caller the rows the join through the policies gave', async () => {
    const all = `{${Object.values(node).join(',')}}`;
    for (const name of NAMES) {
      for (const workspace of [ws, other]) {
        await app.begin(async (sql) => {
          await settings(sql, name, workspace);
          const before = await sql`
            select f.id, f.level, f.restricted, n.owner_principal_id as owner_id, fv.size_bytes
              from node_facts(${all}::uuid[]) f
              join nodes n on n.id = f.id
              left join file_versions fv on fv.node_id = n.id and fv.version = n.current_version
             order by f.id`;
          const now = await sql`select * from node_details(${all}::uuid[]) order by id`;
          expect([...now], `${name}`).toEqual([...before]);
          const seen = (await sql`select id from nodes order by id`).map((row) => row.id);
          expect(
            now.map((row) => row.id),
            name,
          ).toEqual(seen);
        });
      }
    }
  });

  it('carries the owner and the size of the current version', async () => {
    const rows = await as(
      'v',
      (sql) =>
        sql`select * from node_details(${`{${nodeId('notes')},${nodeId('notes/team.md')},${nodeId('ops/runbook.md')}}`}::uuid[]) order by size_bytes nulls first`,
    );
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        id: nodeId('notes'),
        level: 'view',
        restricted: false,
        owner_id: who.admin,
        size_bytes: null,
      },
      {
        id: nodeId('notes/team.md'),
        level: 'view',
        restricted: false,
        owner_id: who.admin,
        size_bytes: 'notes/team.md'.length,
      },
    ]);
  });
});

describe('the readable set of a deep tree', () => {
  // Last in this file: it leaves its tree in the database, for the API's own connection to read.
  // DEV-35179: the set asks what lies below the few folders that decide, not what each node lies under.
  it('is that set in a deep tree with folders closed at every depth, sorted, however many grants', async () => {
    const read = await seed.begin(async (sql) => {
      // 1,000 nodes, each under one of the 100 before it: up to 30 deep. Fixed, not random.
      await sql`
        insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           visibility, access, deleted_at)
        with recursive made as (
          select i, md5('tree' || i)::uuid as id,
                 case when i > 12 then i - 1 - (hashint4(i) & 1023) % least(i - 1, 100) end as above
            from generate_series(1, 1000) i),
        placed as (
          select i, id, null::uuid as parent, '{}'::uuid[] as ancestors, 't' || i as path from made where above is null
          union all
          select m.i, m.id, p.id, p.ancestors || p.id, p.path || '/t' || m.i
            from placed p join made m on m.above = p.i)
        select id, ${ws}, parent, 'folder', 't' || i, path, ancestors, ${who.admin as string},
               'workspace', case when i % 37 = 0 then 'restricted' else 'open' end,
               case when i % 83 = 0 then now() end
          from placed`;
      // Few grants for b, a team agent and the group of a; for v many.
      await sql`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        select ${ws}, md5('tree' || i)::uuid, kind, who, 'view'
          from (select 'principal' as kind, ${who.b as string}::uuid as who, array[74, 333, 900] as at
                union all select 'principal', ${who.ciBot as string}, array(select generate_series(1, 9))
                union all select 'group', (select id from groups where workspace_id = ${ws}), array[111, 500]
                union all select 'principal', ${who.v as string}, array(select generate_series(10, 990, 10))) g,
               unnest(g.at) i`;
      // Without statistics first, as after a restore. What it is held to then comes once, with them.
      const setsNow = async () => {
        const sets: Record<string, string[]> = {};
        for (const name of NAMES) {
          await settings(sql, name, ws);
          sets[name] = (await sql`select readable_node_ids_now() as ids`)[0]?.ids;
        }
        return sets;
      };
      const unread = await setsNow();
      await sql`analyze nodes, grants`;
      const withThem = await setsNow();
      for (const name of NAMES) {
        await settings(sql, name, ws);
        const [old] = await sql`
          select array(select x from unnest(readable_node_ids_30()) x order by x) as ids`;
        expect(withThem[name], name).toEqual(old?.ids);
        expect(unread[name], `${name}, without statistics`).toEqual(old?.ids);
      }
      // And each table whose policy looks its rows up in the sorted set shows the rows of those nodes.
      await sql`
        with m as (
          insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
          select ${ws}, md5('tree' || i)::uuid, '\\x00', 'accepted', ${who.admin as string}, 'tree ' || i
            from generate_series(1, 1000) i
          returning id, folder_node_id),
        c as (
          insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
          select ${ws}, 'memory', id, folder_node_id, 0, '\\x00', '' from m
          returning id, node_id)
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id)
        select ${ws}, id, node_id, 'fake' from c`;
      await sql`
        insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
        select ${ws}, 'agent_save', md5('tree' || i)::uuid, '\\x00', 'tree ' || i from generate_series(1, 1000) i`;
      return withThem;
    });
    const tables = [
      ['nodes', 'id'],
      ['memories', 'folder_node_id'],
      ['chunks', 'node_id'],
      ['chunk_embeddings', 'node_id'],
      ['memory_counts', 'folder_node_id'],
      ['source_items', 'folder_node_id'],
    ] as const;
    const inTree = new Set(
      (await seed`select md5('tree' || i)::uuid as id from generate_series(1, 1000) i`).map(
        (r) => r.id,
      ),
    );
    for (const name of NAMES) {
      const mine = read[name]?.filter((id) => inTree.has(id));
      for (const [table, column] of tables) {
        const rows = await as(name, (sql) =>
          sql.unsafe(
            `select distinct ${column} as id from ${table} where ${column} is not null order by 1`,
          ),
        );
        const shown = rows.map((row) => row.id).filter((id) => inTree.has(id));
        expect(shown, `${table} for ${name}`).toEqual(mine);
      }
    }
    const sizes = NAMES.map((name) => read[name]?.length ?? 0);
    // Everything open for admin, less for each other member, a part for the team agent, none for out.
    const [forAdmin = 0, ...others] = sizes;
    expect(forAdmin).toBeGreaterThan(500);
    for (const size of others) expect(size).toBeLessThan(forAdmin);
    expect(read.ciBot?.length).toBeGreaterThan(100);
    expect(read.out).toEqual([]);
  });

  // DEV-35179: it looks at every node of the workspace. Out of the table that was a page for each.
  // Counted by the caller's own transaction. pg_stat_user_indexes adds up all connections, and each
  // hands its counts over up to seconds late: scans of the test before this one came in between.
  it('is read from an index alone, for every caller', async () => {
    await seed`vacuum nodes`;
    for (const name of NAMES) {
      // A set is kept for every connection (440), and two of the names are one caller: without it each computes.
      await seed`delete from readable_kept`;
      const [before, after] = await as(name, async (sql) => {
        const used = async () =>
          (
            await sql`select pg_stat_get_xact_numscans(i)::int as scans,
                             pg_stat_get_xact_tuples_fetched(i)::int as fetched
                        from cast('nodes_readable_idx'::regclass as oid) i`
          )[0] as unknown as { scans: number; fetched: number };
        const first = await used();
        await sql`select readable_node_ids()`;
        return [first, await used()] as const;
      });
      expect(after.scans - before.scans, `scans for ${name}`).toBe(1);
      expect(after.fetched - before.fetched, `rows from the table for ${name}`).toBe(0);
    }
  });
});
