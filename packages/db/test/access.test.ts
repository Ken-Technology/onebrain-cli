import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Name = 'admin' | 'a' | 'b' | 'v' | 'out' | 'aClaude' | 'bClaude' | 'ciBot';
let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws: string;
const who = {} as Record<Name, string>;
const node: Record<string, string> = {};
const nodeId = (path: string): string => node[path] ?? 'missing node';
const owners: Partial<Record<Name, Name>> = { aClaude: 'a', bClaude: 'b' };

/** Runs fn as onebrain_app with the settings withPrincipal sets for this principal. */
function as<T>(name: Name, fn: (sql: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return app.begin(async (sql) => {
    await sql`select set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${who[name]}, true),
                     set_config('app.acts_as', ${who[owners[name] ?? name]}, true)`;
    return fn(sql);
  }) as Promise<T>;
}
const readable = (name: Name) =>
  as(name, async (sql) => (await sql`select path from nodes`).map((r) => r.path as string).sort());
const level = (name: Name, path: string | null) =>
  as(
    name,
    async (sql) =>
      (await sql`select node_access(${path === null ? null : nodeId(path)}::uuid) as level`)[0]
        ?.level ?? null,
  );

async function addNode(
  path: string,
  opts: { access?: 'restricted'; visibility?: 'private'; owner?: Name; deleted?: boolean } = {},
) {
  const parts = path.split('/');
  const ancestors = parts.slice(0, -1).map((_, i) => node[parts.slice(0, i + 1).join('/')]);
  const kind = path.endsWith('.md') ? 'file' : 'folder';
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${ws}, ${ancestors.at(-1) ?? null}, ${kind}, ${parts.at(-1) ?? path}, ${path}, ${`{${ancestors.join(',')}}`}::uuid[],
            ${who[opts.owner ?? 'admin']}, ${opts.visibility ?? 'workspace'}, ${kind === 'folder' ? (opts.access ?? 'open') : null},
            ${kind === 'folder' ? 'inherit' : null}, case when ${opts.deleted === true} then now() end)
    returning id`;
  node[path] = row?.id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await seed`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'Kenso', 'kenso') returning id`;
  ws = workspace?.id;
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
  const agents = [
    ['aClaude', 'a'],
    ['bClaude', 'b'],
    ['ciBot', null],
  ] as const;
  for (const [name, owner] of agents) {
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
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('me', { owner: 'a', visibility: 'private' }); // a's own me folder: everything under me/ is private
  await addNode('me/notes.md', { owner: 'a', visibility: 'private' });
  await addNode('ops', { access: 'restricted' });
  await addNode('ops/runbook.md');
  await addNode('old', { deleted: true });
  await addNode('old/x.md');
  const grant = (path: string, kind: string, grantee: string, role: string) =>
    seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${nodeId(path)}, ${kind}, ${grantee}, ${role})`;
  await grant('clients/acme', 'group', team?.id, 'edit');
  await grant('ops', 'principal', who.ciBot, 'view');
  await grant('ops/runbook.md', 'principal', who.b, 'edit');
  await grant('notes/team.md', 'principal', who.v, 'edit');
});
afterAll(async () => {
  await database?.drop(); // closes both pools, then drops the database
});

describe('who reads what', () => {
  it('shows a member every open node and nothing restricted, deleted or private to someone else', async () => {
    expect(await readable('v')).toEqual(['clients', 'notes', 'notes/team.md']);
  });

  it('adds what a grant gives, down the tree, to a person and through a group', async () => {
    expect(await readable('b')).toEqual(['clients', 'notes', 'notes/team.md', 'ops/runbook.md']);
    expect(await readable('a')).toEqual([
      'clients',
      'clients/acme',
      'clients/acme/overview.md',
      'me',
      'me/notes.md',
      'notes',
      'notes/team.md',
    ]);
  });

  it("hides another person's me/ from an admin who reads everything else", async () => {
    expect(await readable('admin')).toEqual([
      'clients',
      'clients/acme',
      'clients/acme/overview.md',
      'notes',
      'notes/team.md',
      'ops',
      'ops/runbook.md',
    ]);
  });

  it('gives an owned agent exactly what its person reads', async () => {
    expect(await readable('aClaude')).toEqual(await readable('a'));
    expect(await readable('bClaude')).toEqual(await readable('b'));
  });

  it('gives a workspace-owned agent only its grants, and a non-member nothing', async () => {
    expect(await readable('ciBot')).toEqual(['ops', 'ops/runbook.md']);
    expect(await readable('out')).toEqual([]);
  });

  it('gives each person their own me/ at the same paths, read only by them and their agents', async () => {
    const [bMe] = await seed`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${ws}, 'folder', 'me', 'me', '{}'::uuid[], ${who.b}, 'private', 'open', 'inherit') returning id`;
    const [bNotes] = await seed`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
      values (${ws}, ${bMe?.id}, 'file', 'notes.md', 'me/notes.md', ${`{${bMe?.id}}`}::uuid[], ${who.b}, 'private') returning id`;
    const ids = (name: Name) =>
      as(name, async (sql) =>
        (await sql`select id from nodes where path = 'me' or path like 'me/%' order by path`).map(
          (r) => r.id as string,
        ),
      );
    try {
      expect(await ids('b')).toEqual([bMe?.id, bNotes?.id]);
      expect(await ids('bClaude')).toEqual([bMe?.id, bNotes?.id]);
      expect(await ids('a')).toEqual([node.me, node['me/notes.md']]);
      expect(await ids('admin')).toEqual([]);
      expect(await level('b', 'me/notes.md')).toBeNull(); // a's file: b's own me/notes.md does not open it
    } finally {
      await seed`delete from nodes where id = ${bMe?.id}`; // the file goes with it (nodes_parent_fk cascades)
    }
  });

  it('agrees with node_access for every principal and node', async () => {
    const all = `{${Object.values(node).join(',')}}`;
    for (const name of Object.keys(who) as Name[]) {
      const [row] = await as(
        name,
        (sql) => sql`
        select (select coalesce(array_agg(x order by x), '{}') from unnest(readable_node_ids()) x) as ids,
               (select coalesce(array_agg(n order by n), '{}') from unnest(${all}::uuid[]) n where node_access(n) is not null) as seen`,
      );
      expect(row?.ids, name).toEqual(row?.seen);
    }
  });
});

describe('who writes and manages what', () => {
  it('ranks view, edit and manage by role, grant and ownership', async () => {
    expect(await level('v', 'notes')).toBe('view');
    expect(await level('v', 'notes/team.md')).toBe('edit');
    expect(await level('b', 'notes/team.md')).toBe('edit');
    expect(await level('b', 'clients/acme')).toBeNull();
    expect(await level('b', 'ops/runbook.md')).toBe('edit');
    expect(await level('a', 'clients/acme/overview.md')).toBe('edit');
    expect(await level('a', 'me/notes.md')).toBe('manage');
    expect(await level('admin', 'me/notes.md')).toBeNull();
    expect(await level('admin', 'clients/acme')).toBe('manage');
    expect(await level('ciBot', 'ops')).toBe('view');
  });

  it('ranks the workspace root by role alone', async () => {
    expect([
      await level('admin', null),
      await level('b', null),
      await level('v', null),
      await level('ciBot', null),
    ]).toEqual(['manage', 'edit', 'view', null]);
  });

  it('answers can_write and can_manage from the same levels', async () => {
    const [row] = await as(
      'a',
      (sql) =>
        sql`select can_write(${nodeId('clients/acme')}::uuid) as w, can_manage(${nodeId('clients/acme')}::uuid) as m`,
    );
    expect({ ...row }).toEqual({ w: true, m: false });
  });
});

describe('row-level security on content and writes', () => {
  it('filters versions, chunks and memories by their node, or by the private owner', async () => {
    const [version] = await seed`
      insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via)
      values (${ws}, ${nodeId('clients/acme/overview.md')}, 1, '\\x00', 'h', 'create', ${who.a}, 'rest') returning id`;
    await seed`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${ws}, 'file_version', ${version?.id}, ${nodeId('clients/acme/overview.md')}, 0, '\\x00', to_tsvector('english', 'acme'))`;
    await seed`
      insert into memories (workspace_id, owner_principal_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
      values (${ws}, ${who.a}, '\\x00', 'unreviewed', now(), ${who.a}, 'k1')`;
    const counts = (name: Name) =>
      as(name, async (sql) => ({
        ...(
          await sql`
        select (select count(*)::int from file_versions) as versions, (select count(*)::int from chunks) as chunks,
               (select count(*)::int from memories) as memories`
        )[0],
      }));
    expect(await counts('a')).toEqual({ versions: 1, chunks: 1, memories: 1 });
    expect(await counts('aClaude')).toEqual({ versions: 1, chunks: 1, memories: 1 });
    expect(await counts('b')).toEqual({ versions: 0, chunks: 0, memories: 0 });
    expect(await counts('bClaude')).toEqual({ versions: 0, chunks: 0, memories: 0 });
    expect(await counts('admin')).toEqual({ versions: 1, chunks: 1, memories: 0 });
    // Versions are immutable and the app never deletes memories: both are refused outright.
    await expect(as('a', (sql) => sql`update file_versions set via = 'cli'`)).rejects.toMatchObject(
      {
        code: '42501',
      },
    );
    await expect(as('a', (sql) => sql`delete from memories`)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('lets a writer insert a node and read it back in the same statement', async () => {
    const rows = await as(
      'a',
      (sql) => sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
      values (${ws}, ${nodeId('clients/acme')}, 'file', 'plan.md', 'clients/acme/plan.md',
              ${`{${nodeId('clients')},${nodeId('clients/acme')}}`}::uuid[], ${who.a}, 'workspace')
      returning id, path`,
    );
    expect(rows.map((r) => r.path)).toEqual(['clients/acme/plan.md']);
    node['clients/acme/plan.md'] = rows[0]?.id;
    // A top-level file: no parent, no ancestors, and access null, as putFile writes it.
    const top = await as(
      'b',
      (sql) => sql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, current_version)
      values (${ws}, 'file', 'readme.md', 'readme.md', ${who.b}, 0) returning path`,
    );
    expect(top.map((r) => r.path)).toEqual(['readme.md']);
    expect(await readable('v')).toContain('readme.md');
  });

  it("refuses a node where the caller cannot write, and anything in someone else's me/", async () => {
    const insert = (
      name: Name,
      parent: string,
      path: string,
      visibility = 'workspace',
      owner: Name = name,
    ) =>
      as(
        name,
        (sql) => sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
        values (${ws}, ${nodeId(parent)}, 'file', 'x.md', ${path}, ${`{${nodeId(parent)}}`}::uuid[], ${who[owner]}, ${visibility})`,
      );
    await expect(insert('b', 'clients/acme', 'clients/acme/x.md')).rejects.toThrow();
    await expect(insert('v', 'notes', 'notes/x.md')).rejects.toThrow();
    // 42501, not 23514: these rows pass the schema's me/ checks and fail only the policy.
    await expect(insert('b', 'me', 'me/x.md', 'private', 'a')).rejects.toMatchObject({
      code: '42501',
    });
    // a's me folder, b's file
    await expect(insert('b', 'me', 'me/x.md', 'private', 'b')).rejects.toMatchObject({
      code: '42501',
    });
    // The schema itself refuses a shared node under me/ and a private one outside it.
    await expect(insert('a', 'me', 'me/y.md', 'workspace')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert('a', 'notes', 'notes/y.md', 'private')).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('lets any member, a viewer too, create their own me folder with no right on the root', async () => {
    const rows = await as(
      'v',
      (sql) => sql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
      values (${ws}, 'folder', 'me', 'me', ${who.v}, 'private', 'open', 'inherit') returning path`,
    );
    expect(rows.map((r) => r.path)).toEqual(['me']);
    // A workspace-owned agent acts for nobody, so it has no me/.
    await expect(
      as(
        'ciBot',
        (sql) => sql`
        insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
        values (${ws}, 'folder', 'me', 'me', ${who.ciBot}, 'private')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('soft-deletes with RETURNING and then hides the node', async () => {
    const rows = await as(
      'a',
      (sql) =>
        sql`update nodes set deleted_at = now() where id = ${nodeId('clients/acme/plan.md')} returning id`,
    );
    expect(rows).toHaveLength(1);
    expect(await readable('a')).not.toContain('clients/acme/plan.md');
    // A hard delete needs manage: a may edit the file but not delete it.
    await expect(
      as('a', (sql) => sql`delete from nodes where id = ${nodeId('clients/acme/overview.md')}`),
    ).rejects.toMatchObject({ code: 'OB403' });
  });

  it('lets only a manager change folder flags or move a node', async () => {
    await expect(
      as('b', (sql) => sql`update nodes set access = 'restricted' where id = ${nodeId('notes')}`),
    ).rejects.toMatchObject({ code: 'OB403' });
    // a may edit overview.md, but moving it out of the restricted folder would open it to everyone.
    await expect(
      as(
        'a',
        (sql) =>
          sql`update nodes set parent_id = null, ancestors = '{}', path = 'overview.md' where id = ${nodeId('clients/acme/overview.md')}`,
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
    const rows = await as(
      'admin',
      (sql) =>
        sql`update nodes set write_policy = 'direct' where id = ${nodeId('notes')} returning write_policy`,
    );
    expect(rows[0]?.write_policy).toBe('direct');
  });

  it('lets only a manager grant, and never to an agent owned by a person', async () => {
    const grant = (name: Name, grantee: Name) =>
      as(
        name,
        (sql) => sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${ws}, ${nodeId('clients/acme')}, 'principal', ${who[grantee]}, 'view')`,
      );
    await expect(grant('a', 'b')).rejects.toThrow();
    await expect(grant('admin', 'aClaude')).rejects.toThrow();
    // a sees the acme-team grant on clients/acme but cannot remove it.
    await expect(
      as('a', (sql) => sql`delete from grants where node_id = ${nodeId('clients/acme')}`),
    ).rejects.toMatchObject({ code: 'OB403' });
    await grant('admin', 'ciBot');
    expect(await readable('ciBot')).toContain('clients/acme/overview.md');
    // Only a grant's role changes, and only with manage on its node: even an admin cannot move one.
    await expect(
      as(
        'admin',
        (sql) =>
          sql`update grants set node_id = ${nodeId('notes')} where node_id = ${nodeId('clients/acme')} and grantee_id = ${who.ciBot}`,
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
    await expect(
      as(
        'a',
        (sql) => sql`update grants set role = 'manage' where node_id = ${nodeId('clients/acme')}`,
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
    const changed = await as(
      'admin',
      (sql) =>
        sql`update grants set role = 'edit' where node_id = ${nodeId('clients/acme')} and grantee_id = ${who.ciBot} returning role`,
    );
    expect(changed.map((r) => r.role)).toEqual(['edit']);
  });

  it('refuses an update unless the caller may write the row where it was', async () => {
    const [memory] = await seed`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
      values (${ws}, ${nodeId('notes')}, ${who.a}, '\\x00', 'unreviewed', now(), ${who.a}, 'k2') returning id`;
    // v only views notes but may edit notes/team.md: with check alone, which sees only the new row, would let v move it there.
    await expect(
      as(
        'v',
        (sql) =>
          sql`update memories set folder_node_id = ${nodeId('notes/team.md')} where id = ${memory?.id}`,
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
    expect(
      await as(
        'a',
        (sql) => sql`update memories set valid_from = now() where id = ${memory?.id} returning id`,
      ),
    ).toHaveLength(1);
    const triggers = await seed`
      select tgname from pg_trigger
      where tgname in ('improvements_write_update', 'memories_write_update', 'source_items_write_update')
      order by tgname`;
    expect(triggers.map((r) => r.tgname)).toEqual([
      'improvements_write_update',
      'memories_write_update',
      'source_items_write_update',
    ]);
  });
});
