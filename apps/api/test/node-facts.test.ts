// What a Node says beyond its row: its owner, the caller's own level, whether it or a folder
// above it is restricted, and the size of a file's current version.
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadNodeFacts } from '../../../packages/domain/src/tree/nodes.ts';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

type Api = ReturnType<Stack['api']>;
let stack: Stack;
let admin: Api;
let editor: Api;
let viewer: Api;
let adminId = '';
const kenso = { params: { path: { workspace: 'kenso' } } };
const tree = async (api: Api, path: string) =>
  api.GET('/v1/workspaces/{workspace}/tree', {
    params: { path: { workspace: 'kenso' }, query: { path } },
  });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = stack.api(await stack.token('admin@test'));
  const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  for (const [email, role] of [
    ['b@test', 'editor'],
    ['v@test', 'viewer'],
  ] as const) {
    const [person] =
      await stack.adminSql`insert into principals (kind, email, display_name) values ('user', ${email}, ${email}) returning id`;
    await stack.adminSql`insert into workspace_members (workspace_id, principal_id, role) values (${ws?.id}, ${person?.id}, ${role})`;
  }
  editor = stack.api(await stack.token('b@test'));
  viewer = stack.api(await stack.token('v@test'));
  const [owner] =
    await stack.adminSql`select id::text as id from principals where email = 'admin@test'`;
  adminId = owner?.id as string;

  const write = (path: string) =>
    admin.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path, body: `# ${path}`, baseVersion: 0 },
    });
  expect((await write('open/a.md')).response.status).toBe(200);
  const locked = await admin.POST('/v1/workspaces/{workspace}/folders', {
    ...kenso,
    body: { path: 'locked', access: 'restricted' },
  });
  expect(locked.response.status).toBe(201);
  expect(locked.data).toMatchObject({ level: 'manage', restricted: true, owner: { id: adminId } });
  expect((await write('locked/b.md')).response.status).toBe(200);
  const grant = await admin.PUT('/v1/workspaces/{workspace}/grants', {
    ...kenso,
    body: { path: 'locked/b.md', principal: 'v@test', role: 'view' },
  });
  expect(grant.response.status).toBe(200);

  // More ways to hold a level, for the tests of node_facts below. None is under open/ or locked/
  // as a live node, so the listings above stay as they were.
  // A second restricted folder: b@test edits vault/deep through a group, v@test manages one file.
  const vault = await admin.POST('/v1/workspaces/{workspace}/folders', {
    ...kenso,
    body: { path: 'vault', access: 'restricted' },
  });
  expect(vault.response.status).toBe(201);
  expect((await write('vault/deep/c.md')).response.status).toBe(200);
  expect((await write('vault/top.md')).response.status).toBe(200);
  const [team] = await stack.adminSql`
    insert into groups (workspace_id, name) values (${ws?.id}, 'vault-team') returning id`;
  await stack.adminSql`
    insert into group_members (workspace_id, group_id, principal_id)
    select ${ws?.id}, ${team?.id}, id from principals where email = 'b@test'`;
  await stack.adminSql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${ws?.id}, id, 'group', ${team?.id}, 'edit' from nodes where path = 'vault/deep'`;
  const manage = await admin.PUT('/v1/workspaces/{workspace}/grants', {
    ...kenso,
    body: { path: 'vault/deep/c.md', principal: 'v@test', role: 'manage' },
  });
  expect(manage.response.status).toBe(200);
  // A deleted file, a private file of the admin's, and a second workspace with its own file.
  expect((await write('open/gone.md')).response.status).toBe(200);
  const gone = await admin.DELETE('/v1/workspaces/{workspace}/nodes', {
    params: { path: { workspace: 'kenso' }, query: { path: 'open/gone.md' } },
  });
  expect(gone.response.status).toBe(204);
  expect((await write('me/admin-own.md')).response.status).toBe(200);
  await stack.bootstrap('Other', 'other@test', 'other');
  const other = stack.api(await stack.token('other@test'));
  const elsewhere = await other.PUT('/v1/workspaces/{workspace}/files', {
    params: { path: { workspace: 'other' } },
    body: { path: 'notes/x.md', body: 'Other workspace', baseVersion: 0 },
  });
  expect(elsewhere.response.status).toBe(200);
});
afterAll(() => stack?.stop());

type Fact = { id: string; level: string; restricted: boolean };
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const idOf = async (path: string, workspace = 'kenso'): Promise<string> => {
  const [row] = await stack.adminSql`
    select n.id::text as id from nodes n join workspaces w on w.id = n.workspace_id
    where n.path = ${path} and w.slug = ${workspace}`;
  return row?.id as string;
};
/** Runs `query` as one person in one workspace: the scope withPrincipal sets, on the owner's connection. */
const scoped = <T>(
  email: string,
  workspace: string,
  query: (sql: Stack['adminSql']) => Promise<T>,
): Promise<T> =>
  stack.adminSql.begin(async (sql) => {
    await sql`
      select set_config('app.workspace_id', (select id::text from workspaces where slug = ${workspace}), true),
             set_config('app.acts_as', (select id::text from principals where email = ${email}), true)`;
    return query(sql as unknown as Stack['adminSql']);
  }) as Promise<T>;
/** node_facts for these ids, as one person in kenso: one array parameter, as the loader sends it. */
const factsAs = (email: string, ids: string[], workspace = 'kenso') =>
  scoped(email, workspace, async (sql) => {
    const rows = await sql<Fact[]>`
      select id::text as id, level, restricted from node_facts(${`{${ids.join(',')}}`}::uuid[]) order by id`;
    return rows.map((row) => ({ ...row }));
  });

it("gives a file the caller's own level: manage for an admin, edit for an editor, view for a viewer", async () => {
  const levels: string[] = [];
  for (const api of [admin, editor, viewer]) {
    const open = await tree(api, 'open');
    expect(open.response.status).toBe(200);
    const [file] = open.data?.children ?? [];
    expect(file).toMatchObject({
      path: 'open/a.md',
      restricted: false,
      owner: { id: adminId, displayName: expect.any(String) },
      sizeBytes: 11, // the UTF-8 bytes of '# open/a.md', stored by putFile
    });
    levels.push((file as { level: string }).level);
  }
  expect(levels).toEqual(['manage', 'edit', 'view']);
});

it('marks a file under a restricted folder as restricted, also for a reader who cannot see the folder', async () => {
  const forAdmin = await tree(admin, 'locked');
  expect(forAdmin.data?.node).toMatchObject({ level: 'manage', restricted: true });
  expect(forAdmin.data?.children).toEqual([
    expect.objectContaining({ path: 'locked/b.md', level: 'manage', restricted: true }),
  ]);
  // The viewer reads the file through its own grant and gets 404 for the folder above it.
  expect((await tree(viewer, 'locked')).response.status).toBe(404);
  const forViewer = await tree(viewer, 'locked/b.md');
  expect(forViewer.response.status).toBe(200);
  expect(forViewer.data?.node).toMatchObject({ level: 'view', restricted: true });
  // The editor has no grant: the file does not exist for them.
  expect((await tree(editor, 'locked/b.md')).response.status).toBe(404);
});

it('gives a private file manage to its owner and never restricted', async () => {
  const put = await editor.PUT('/v1/workspaces/{workspace}/files', {
    ...kenso,
    body: { path: 'me/own.md', body: 'Mine', baseVersion: 0 },
  });
  expect(put.response.status).toBe(200);
  const mine = await tree(editor, 'me');
  expect(mine.data?.children).toEqual([
    expect.objectContaining({ path: 'me/own.md', level: 'manage', restricted: false }),
  ]);
});

it('node_facts answers for a node the caller reads, counting a restricted folder they cannot see', async () => {
  const [b, locked, open] = [
    await idOf('locked/b.md'),
    await idOf('locked'),
    await idOf('open/a.md'),
  ];
  expect(await factsAs('admin@test', [b])).toEqual([{ id: b, level: 'manage', restricted: true }]);
  // v@test reads the file through its own grant and cannot see the folder that restricts it.
  expect(await factsAs('v@test', [b, locked])).toEqual([
    { id: b, level: 'view', restricted: true },
  ]);
  expect(await factsAs('b@test', [open])).toEqual([{ id: open, level: 'edit', restricted: false }]);
  // Levels from a group grant on a folder above, and from a grant on the file itself.
  const [deep, c, top] = [
    await idOf('vault/deep'),
    await idOf('vault/deep/c.md'),
    await idOf('vault/top.md'),
  ];
  const byId = (rows: Fact[]) =>
    Object.fromEntries(rows.map((row) => [row.id, [row.level, row.restricted]]));
  expect(byId(await factsAs('b@test', [deep, c, top]))).toEqual({
    [deep]: ['edit', true],
    [c]: ['edit', true],
  });
  expect(byId(await factsAs('v@test', [deep, c, top]))).toEqual({ [c]: ['manage', true] });
});

it('node_facts tells hidden from missing in no way: no row for a hidden node, a deleted one, another workspace or an unknown id', async () => {
  const hidden = await idOf('locked/b.md'); // b@test has no grant on it
  const gone = await idOf('open/gone.md');
  const foreign = await idOf('notes/x.md', 'other');
  const adminOwn = await idOf('me/admin-own.md');
  for (const id of [hidden, gone, foreign, adminOwn, UNKNOWN]) {
    expect([id, await factsAs('b@test', [id])]).toEqual([id, []]);
  }
  // One call with all of them and one readable node: only the readable one comes back.
  const open = await idOf('open/a.md');
  expect(await factsAs('b@test', [hidden, gone, open, foreign, adminOwn, UNKNOWN, open])).toEqual([
    { id: open, level: 'edit', restricted: false },
  ]);
  expect(await factsAs('b@test', [])).toEqual([]);
});

it('node_facts is bound to the current workspace, whoever asks', async () => {
  const foreign = await idOf('notes/x.md', 'other');
  const open = await idOf('open/a.md');
  // An admin of kenso asks for the other workspace's node; its own admin asks from kenso's scope.
  expect(await factsAs('admin@test', [foreign])).toEqual([]);
  expect(await factsAs('other@test', [foreign, open], 'kenso')).toEqual([]);
  // In its own workspace the same node answers, and kenso's does not.
  expect(await factsAs('other@test', [foreign, open], 'other')).toEqual([
    { id: foreign, level: 'manage', restricted: false },
  ]);
});

it('node_facts never says restricted under me/, whatever the folder above holds', async () => {
  const own = await idOf('me/own.md'); // b@test's, written above
  expect(await factsAs('b@test', [own])).toEqual([{ id: own, level: 'manage', restricted: false }]);
  expect(await factsAs('admin@test', [own])).toEqual([]); // private: not even an admin
  // Access rules do not apply under me/: a flag forced onto the private folder changes nothing.
  const [me] = await stack.adminSql`
    select n.id from nodes n join principals p on p.id = n.owner_principal_id
    where n.path = 'me' and p.email = 'b@test'`;
  await stack.adminSql`update nodes set access = 'restricted' where id = ${me?.id}`;
  try {
    expect(await factsAs('b@test', [own, me?.id as string])).toEqual(
      [
        { id: own, level: 'manage', restricted: false },
        { id: me?.id, level: 'manage', restricted: false },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
  } finally {
    await stack.adminSql`update nodes set access = 'open' where id = ${me?.id}`;
  }
});

it('node_facts is a definer function with a fixed search_path, executable by the app role only', async () => {
  const [fn] = await stack.adminSql`
    select prosecdef as definer, proconfig as config, provolatile as volatility,
           pg_get_function_result(oid) as returns
    from pg_proc where oid = 'node_facts(uuid[])'::regprocedure`;
  expect(fn).toEqual({
    definer: true,
    config: ['search_path=public, pg_temp'],
    volatility: 's',
    returns: 'TABLE(id uuid, level text, restricted boolean)',
  });
  const [grants] = await stack.adminSql`
    select has_function_privilege('public', 'node_facts(uuid[])', 'execute') as everyone,
           has_function_privilege('onebrain_app', 'node_facts(uuid[])', 'execute') as app,
           has_function_privilege('onebrain_worker', 'node_facts(uuid[])', 'execute') as worker,
           has_function_privilege('onebrain_loop', 'node_facts(uuid[])', 'execute') as loop`;
  expect(grants).toEqual({ everyone: false, app: true, worker: false, loop: false });
  // The per-node function it replaced is gone.
  const old = await stack.adminSql`select 1 from pg_proc where proname = 'node_restricted'`;
  expect(old.length).toBe(0);
});

it('node_facts equals node_access and the per-node restricted rule, for every node as each person', async () => {
  // The rule node_restricted(uuid) held, asked one node at a time: false unless the caller reads
  // the node; else whether the node or a folder above it is restricted; never under me/.
  const perNode = (sql: Stack['adminSql']) => sql<Fact[]>`
    select n.id::text as id, node_access(n.id) as level,
           case when node_access(n.id) is null then false else coalesce((
             select bool_or(p.access::text = 'restricted')
             from nodes m
             join nodes p on p.workspace_id = m.workspace_id and p.id = any (m.ancestors || m.id)
             where m.id = n.id and m.workspace_id = (select app_workspace_id())
               and m.visibility::text <> 'private'), false) end as restricted
    from nodes n order by n.id`;
  // Every node of every workspace, live or deleted, and an id that is nobody's.
  const setBased = (sql: Stack['adminSql']) => sql<Fact[]>`
    select id::text as id, level, restricted
    from node_facts(array(select id from nodes) || ${UNKNOWN}::uuid) order by id`;
  // A person who is no member of kenso and holds a grant there: a level from the grant alone.
  const [guest] = await stack.adminSql`
    insert into principals (kind, email, display_name) values ('user', 'guest@test', 'guest@test') returning id`;
  await stack.adminSql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select workspace_id, id, 'principal', ${guest?.id}, 'edit' from nodes where path = 'open'`;
  const compare = async () => {
    const seen: Record<string, number> = {};
    for (const [email, workspace] of [
      ['admin@test', 'kenso'],
      ['b@test', 'kenso'],
      ['v@test', 'kenso'],
      ['guest@test', 'kenso'],
      ['other@test', 'kenso'], // no member of kenso, and no grant
      ['other@test', 'other'],
      ['admin@test', 'other'],
    ] as const) {
      const [expected, actual] = await scoped(email, workspace, async (sql) => [
        (await perNode(sql)).filter((row) => row.level !== null).map((row) => ({ ...row })),
        (await setBased(sql)).map((row) => ({ ...row })),
      ]);
      expect([email, workspace, actual]).toEqual([email, workspace, expected]);
      seen[`${email} in ${workspace}`] = actual.length;
    }
    return seen;
  };
  // The fixture exercises each rule: every person reads a different number of nodes.
  const seen = await compare();
  expect(seen['other@test in kenso']).toBe(0);
  expect(seen['admin@test in other']).toBe(0);
  expect(seen['other@test in other']).toBeGreaterThan(0);
  expect(seen['guest@test in kenso']).toBe(2); // open and open/a.md
  expect(seen['admin@test in kenso']).toBeGreaterThan(seen['b@test in kenso'] as number);
  expect(seen['b@test in kenso']).toBeGreaterThan(seen['v@test in kenso'] as number);
  expect(seen['v@test in kenso']).toBeGreaterThan(seen['guest@test in kenso'] as number);
  // And again once a folder with files under it is deleted: nothing below it answers.
  const dropped = await admin.DELETE('/v1/workspaces/{workspace}/nodes', {
    params: { path: { workspace: 'kenso' }, query: { path: 'vault' } },
  });
  expect(dropped.response.status).toBe(204);
  const after = await compare();
  expect(after['admin@test in kenso']).toBe((seen['admin@test in kenso'] as number) - 4);
  expect(await factsAs('v@test', [await idOf('vault/deep/c.md')])).toEqual([]);
});

it('loads the facts of more nodes than a statement has parameters, in one call', async () => {
  const [ws] = await stack.adminSql`select id::text as id from workspaces where slug = 'kenso'`;
  const caller = testCaller({ principalId: adminId, actsAs: adminId, workspaceId: ws?.id });
  const open = await idOf('open/a.md');
  // 70,000 ids: past the 65,535 parameters one statement may bind. One of them is a real node.
  const ids = [...Array.from({ length: 70_000 }, () => randomUUID()), open];
  const db = stack.ctx?.db;
  if (!db) throw new Error('this test runs in process');
  const facts = await withPrincipal(db, caller, (tx) => loadNodeFacts(tx, ids));
  expect([...facts.keys()]).toEqual([open]);
  expect(facts.get(open)).toMatchObject({ level: 'manage', restricted: false });
});

it("reads a file's size from its current version, and null for a folder", async () => {
  await stack.adminSql`
    update file_versions set size_bytes = 9
    where node_id = (select id from nodes where path = 'open/a.md') and version = 1`;
  const open = await tree(admin, 'open');
  expect(open.data?.node).toMatchObject({ path: 'open', sizeBytes: null });
  expect(open.data?.children).toEqual([
    expect.objectContaining({ path: 'open/a.md', sizeBytes: 9 }),
  ]);
});
