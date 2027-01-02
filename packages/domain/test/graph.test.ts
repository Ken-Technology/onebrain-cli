// Web wiring, Stage 3 task 73: GET graph and GET graph/memories. The picture of a folder as the
// caller may read it, the edges between its nodes, and the memories that bear on one node.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { remember } from '../src/memories/remember.ts';
import { createFolder } from '../src/tree/folders.ts';
import {
  GRAPH_MAX_NODES,
  GRAPH_MAX_RELATED,
  GRAPH_MAX_TARGET_ROWS,
  getGraph,
  listGraphMemories,
  relatedEdges,
} from '../src/tree/graph.ts';
import type { Graph } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup } from './improvements/fixture.ts';

type Failure = { code: string; message: string; extra: Record<string, unknown> };

let fx: Fixture;
let boss: Caller; // an admin person: reads the restricted vault
let b: Caller; // an editor with no grant on vault
const ids: Record<string, string> = {};
const mem: Record<string, string> = {};

const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const shape = (f: Failure) => ({ code: f.code, message: f.message, extra: f.extra });
const write = (caller: Caller, path: string) =>
  putFile(fx.ctx, caller, { path, body: `# ${path}`, baseVersion: 0 });
const idOf = async (path: string) => {
  const [row] = await fx.admin.execute<{ id: string }>(
    sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`,
  );
  return row?.id as string;
};
const save = async (caller: Caller, text: string, folder?: string) =>
  (await remember(fx.ctx, caller, folder ? { text, folder } : { text })).memory.id;
/** A memory_targets row as the loop writes it. */
const target = (
  memoryId: string,
  path: string,
  state: 'waiting' | 'considered' | 'cited',
  score: number,
) =>
  fx.admin.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, score)
    select ${fx.kenso}, ${memoryId}, n.id, ${state}, ${score}
      from nodes n
     where n.workspace_id = ${fx.kenso} and n.path = ${path} and n.deleted_at is null`);
const graph = (caller: Caller, input: Parameters<typeof getGraph>[2] = {}) =>
  getGraph(fx.ctx, caller, input);
const memoriesOn = (caller: Caller, node: string, limit?: number) =>
  listGraphMemories(fx.ctx, caller, limit === undefined ? { node } : { node, limit });
const byPath = (reply: Graph) => new Map(reply.nodes.map((node) => [node.path, node]));
const related = (reply: Graph) => reply.edges.filter((edge) => edge.kind === 'related');
const pair = (x: string, y: string) => {
  const [from, to] = [ids[x] as string, ids[y] as string].sort();
  return { from, to, kind: 'related', weight: 1 };
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return row?.id as string;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });

  for (const path of ['docs/a.md', 'docs/b.md', 'docs/guides/c.md']) await write(boss, path);
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await write(boss, 'vault/secret.md');
  await write(fx.asA, 'me/notes.md');
  for (const path of [
    'docs',
    'docs/a.md',
    'docs/b.md',
    'docs/guides',
    'docs/guides/c.md',
    'vault',
    'vault/secret.md',
  ]) {
    ids[path] = await idOf(path);
  }

  mem.shared = await save(boss, 'The plan is shared', 'docs');
  mem.vault = await save(boss, 'The vault holds the keys', 'docs');
  mem.mine = await save(fx.asA, 'A thought of my own'); // private to a@test
  mem.waiting = await save(boss, 'Still waiting on review', 'docs');
  await target(mem.shared, 'docs/a.md', 'cited', 0.8);
  await target(mem.shared, 'docs/b.md', 'cited', 0.8);
  await target(mem.vault, 'docs/a.md', 'cited', 0.7);
  await target(mem.vault, 'vault/secret.md', 'cited', 0.7);
  await target(mem.mine, 'docs/a.md', 'cited', 0.9);
  await target(mem.mine, 'docs/b.md', 'cited', 0.9);
  await target(mem.waiting, 'docs/b.md', 'waiting', 0.95);
  await target(mem.waiting, 'docs/guides/c.md', 'considered', 0.5);
});
afterAll(() => fx?.close());

describe('relatedEdges', () => {
  it('pairs the nodes each memory cites, weights a pair by the memories it shares, heaviest first', () => {
    const edges = relatedEdges([
      { memory_id: 'm1', node_id: 'c' },
      { memory_id: 'm1', node_id: 'a' },
      { memory_id: 'm1', node_id: 'b' },
      { memory_id: 'm2', node_id: 'b' },
      { memory_id: 'm2', node_id: 'a' },
      { memory_id: 'm3', node_id: 'a' },
    ]);
    expect(edges).toEqual([
      { from: 'a', to: 'b', kind: 'related', weight: 2 },
      { from: 'a', to: 'c', kind: 'related', weight: 1 },
      { from: 'b', to: 'c', kind: 'related', weight: 1 },
    ]);
  });
});

describe('GET graph', () => {
  it('draws every folder, file and skill the caller reads, each under its parent', async () => {
    const reply = await graph(boss);
    const nodes = byPath(reply);
    // a@test's me/notes.md is private to a@test: an admin does not see it either.
    expect([...nodes.keys()].sort()).toEqual([
      'docs',
      'docs/a.md',
      'docs/b.md',
      'docs/guides',
      'docs/guides/c.md',
      'vault',
      'vault/secret.md',
    ]);
    expect(nodes.get('docs')?.parent).toBeNull();
    expect(nodes.get('docs/guides/c.md')?.parent).toBe(ids['docs/guides']);
    expect(nodes.get('docs/a.md')).toMatchObject({
      id: ids['docs/a.md'],
      kind: 'file',
      name: 'a.md',
    });
    const contains = reply.edges.filter((edge) => edge.kind === 'contains');
    expect(contains).toHaveLength(5); // a.md, b.md, guides, c.md, secret.md
    expect(contains).toContainEqual({
      from: ids.docs,
      to: ids['docs/a.md'],
      kind: 'contains',
      weight: 1,
    });
    expect(reply.truncated).toBe(false);
  });

  it("draws the caller's own me/ and leaves out the restricted vault for a member without a grant", async () => {
    expect((await graph(fx.asA)).nodes.map((node) => node.path).sort()).toEqual([
      'docs',
      'docs/a.md',
      'docs/b.md',
      'docs/guides',
      'docs/guides/c.md',
      'me',
      'me/notes.md',
    ]);
  });

  it('draws the view folder as the centre, and nothing outside it', async () => {
    const nodes = byPath(await graph(boss, { folder: 'docs' }));
    expect([...nodes.keys()].sort()).toEqual([
      'docs',
      'docs/a.md',
      'docs/b.md',
      'docs/guides',
      'docs/guides/c.md',
    ]);
    expect(nodes.get('docs')?.parent).toBeNull();
    expect(nodes.get('docs/a.md')?.parent).toBe(ids.docs);
  });

  it('leaves out a node the caller cannot read, and no edge points at it', async () => {
    const reply = await graph(b);
    const drawn = new Set(reply.nodes.map((node) => node.id));
    expect(drawn.has(ids.vault as string)).toBe(false);
    expect(drawn.has(ids['vault/secret.md'] as string)).toBe(false);
    for (const edge of reply.edges) {
      expect(drawn.has(edge.from), edge.from).toBe(true);
      expect(drawn.has(edge.to), edge.to).toBe(true);
    }
    expect(JSON.stringify(reply)).not.toContain('vault');
    expect(related(reply)).toEqual([pair('docs/a.md', 'docs/b.md')]);
  });

  it("pairs only cited rows, and another person's private memory adds no edge", async () => {
    // boss reads vault: the vault memory pairs a.md with secret.md. a@test's private memory is
    // not boss's to read, and the waiting and considered rows of the last memory pair nothing.
    const mine = related(await graph(boss));
    expect(mine).toHaveLength(2);
    expect(mine).toContainEqual(pair('docs/a.md', 'docs/b.md'));
    expect(mine).toContainEqual(pair('docs/a.md', 'vault/secret.md'));
    // a@test reads their own memory: the pair a.md and b.md weighs 2 for them.
    expect(related(await graph(fx.asA))).toEqual([
      { ...pair('docs/a.md', 'docs/b.md'), weight: 2 },
    ]);
  });

  it('counts the memories that bear on each node, in any state, that the caller may read', async () => {
    const counts = async (caller: Caller) =>
      Object.fromEntries((await graph(caller)).nodes.map((node) => [node.path, node.memories]));
    expect(await counts(boss)).toMatchObject({
      docs: 0,
      'docs/a.md': 2, // shared, vault
      'docs/b.md': 2, // shared, waiting
      'docs/guides/c.md': 1, // waiting (considered)
      'vault/secret.md': 1,
    });
    expect(await counts(fx.asA)).toMatchObject({ 'docs/a.md': 3, 'docs/b.md': 3 });
    expect(await counts(b)).toMatchObject({ 'docs/a.md': 2, 'docs/b.md': 2 });
  });

  it('counts only live memories: a rejected one is gone from the counts', async () => {
    await fx.admin.execute(sql`update memories set status = 'rejected' where id = ${mem.waiting}`);
    try {
      const nodes = byPath(await graph(boss));
      expect(nodes.get('docs/b.md')?.memories).toBe(1);
      expect(nodes.get('docs/guides/c.md')?.memories).toBe(0);
    } finally {
      await fx.admin.execute(
        sql`update memories set status = 'unreviewed' where id = ${mem.waiting}`,
      );
    }
  });

  it('answers a hidden folder exactly as a missing one, and a file as not a folder', async () => {
    const hidden = await failure(graph(b, { folder: 'vault' }));
    const missing = await failure(graph(b, { folder: 'nothing' }));
    expect(hidden.code).toBe('not_found');
    expect(JSON.stringify(shape(hidden)).replaceAll('vault', '<typed>')).toBe(
      JSON.stringify(shape(missing)).replaceAll('nothing', '<typed>'),
    );
    expect((await failure(graph(boss, { folder: 'docs/a.md' }))).code).toBe('not_found');
  });

  it('keeps a key limited to a path prefix inside it, and counts no memory outside it', async () => {
    const agent: Caller = { ...fx.asAgent, pathPrefix: 'docs' };
    expect((await failure(graph(agent))).code).toBe('insufficient_scope');
    const nodes = byPath(await graph(agent, { folder: 'docs' }));
    // a@test's private memory has no path, so it is outside every prefix.
    expect(nodes.get('docs/a.md')?.memories).toBe(2);
  });

  it('needs the read scope', async () => {
    expect((await failure(graph({ ...boss, scopes: ['write'] }))).code).toBe('insufficient_scope');
  });
});

describe('GET graph/memories', () => {
  it('lists the memories that bear on a node, best score first, at most limit', async () => {
    const texts = (await memoriesOn(boss, ids['docs/b.md'] as string)).data.map((m) => m.text);
    expect(texts).toEqual(['Still waiting on review', 'The plan is shared']);
    const one = await memoriesOn(boss, ids['docs/b.md'] as string, 1);
    expect(one.data.map((m) => m.id)).toEqual([mem.waiting]);
    const theirs = await memoriesOn(fx.asA, ids['docs/b.md'] as string);
    expect(theirs.data.map((m) => m.id)).toEqual([mem.waiting, mem.mine, mem.shared]); // 0.95, 0.9, 0.8
    expect(theirs.data[1]).toMatchObject({ visibility: 'private', folder: null, evidence: [] });
  });

  it('never lists a memory the caller may not read, though it bears on a node they read', async () => {
    const listed = await memoriesOn(b, ids['docs/a.md'] as string);
    expect(listed.data.map((m) => m.id).sort()).toEqual([mem.shared, mem.vault].sort());
  });

  it('answers a hidden node, a missing one and a malformed id the same 404', async () => {
    const hidden = await failure(memoriesOn(b, ids['vault/secret.md'] as string));
    expect(hidden.code).toBe('not_found');
    expect(shape(await failure(memoriesOn(b, randomUUID())))).toEqual(shape(hidden));
    expect(shape(await failure(memoriesOn(b, 'not-a-uuid')))).toEqual(shape(hidden));
  });

  it('answers a node outside a key prefix as missing, and leaves out private memories', async () => {
    const agent: Caller = { ...fx.asAgent, pathPrefix: 'docs' };
    const outside = await failure(memoriesOn(agent, await idOf('me/notes.md')));
    expect(outside.code).toBe('not_found');
    const listed = await memoriesOn(agent, ids['docs/b.md'] as string);
    expect(listed.data.map((m) => m.id)).toEqual([mem.waiting, mem.shared]);
  });
});

describe('audit', () => {
  it('records one event a call, with counts and no text', async () => {
    await graph(boss, { folder: 'docs' });
    await memoriesOn(boss, ids['docs/b.md'] as string);
    const events = await fx.admin.execute<{
      action: string;
      resource_id: string | null;
      detail: Record<string, unknown>;
    }>(sql`
      select action, resource_id, detail from audit_events
       where workspace_id = ${fx.kenso} and actor_principal_id = ${boss.principalId}
         and action in ('tree.graph', 'tree.graph.memories')
       order by seq desc limit 2`);
    // docs: 5 nodes; 4 contains edges and the shared memory's pair (secret.md is not drawn).
    expect([...events].reverse()).toEqual([
      {
        action: 'tree.graph',
        resource_id: ids.docs,
        detail: { nodes: 5, edges: 5, truncated: false },
      },
      { action: 'tree.graph.memories', resource_id: ids['docs/b.md'], detail: { count: 2 } },
    ]);
    expect(JSON.stringify(events)).not.toContain('The plan is shared');
  });
});

describe('the caps', () => {
  it('counts the view folder and the ancestors in limit, and draws an old ancestor', async () => {
    await createFolder(fx.ctx, boss, { path: 'big' });
    // 1,100 folders a day old under big, by SQL.
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy, updated_at)
      select p.workspace_id, p.id, 'folder', 'f' || lpad(g::text, 4, '0'),
             'big/f' || lpad(g::text, 4, '0'), array[p.id], p.owner_principal_id, 'workspace',
             'open', 'inherit', now() - interval '1 day'
        from nodes p, generate_series(1, 1100) as g
       where p.workspace_id = ${fx.kenso} and p.path = 'big' and p.deleted_at is null`);
    await fx.admin.execute(sql`analyze nodes`);
    // The newest node, two folders below an old one.
    await write(boss, 'big/f0001/inner/x.md');

    const small = await graph(boss, { folder: 'big', limit: 50 });
    expect(small.nodes).toHaveLength(50);
    expect(small.truncated).toBe(true);
    const nodes = byPath(small);
    expect(nodes.get('big')?.parent).toBeNull();
    expect(nodes.get('big/f0001')?.parent).toBe(nodes.get('big')?.id);
    expect(nodes.get('big/f0001/inner')?.parent).toBe(nodes.get('big/f0001')?.id);
    expect(nodes.get('big/f0001/inner/x.md')?.parent).toBe(nodes.get('big/f0001/inner')?.id);

    const capped = await graph(boss, { folder: 'big', limit: 5_000 });
    expect(capped.nodes).toHaveLength(GRAPH_MAX_NODES);
    expect(capped.truncated).toBe(true);
  }, 60_000);

  it('keeps the 2,000 heaviest related edges, and says it cut the rest', async () => {
    for (let i = 0; i < 65; i += 1) await write(boss, `wide/w${String(i).padStart(2, '0')}.md`);
    const all = await save(boss, 'Every wide file at once', 'wide');
    const two = await save(boss, 'Only the first two wide files', 'wide');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select ${fx.kenso}, ${all}, n.id, 'cited', 0.5
        from nodes n where n.workspace_id = ${fx.kenso} and n.path like 'wide/%' and n.deleted_at is null`);
    await target(two, 'wide/w00.md', 'cited', 0.5);
    await target(two, 'wide/w01.md', 'cited', 0.5);

    const reply = await graph(boss, { folder: 'wide' });
    const edges = related(reply);
    expect(edges).toHaveLength(GRAPH_MAX_RELATED); // 65 * 64 / 2 = 2,080 pairs
    const [from, to] = [await idOf('wide/w00.md'), await idOf('wide/w01.md')].sort();
    expect(edges[0]).toEqual({ from, to, kind: 'related', weight: 2 });
    expect(reply.edges.filter((edge) => edge.kind === 'contains')).toHaveLength(65);
    expect(reply.truncated).toBe(true);
  }, 60_000);

  it('stops reading at 50,000 cited rows and says so, and still counts every memory', async () => {
    const wide = await idOf('wide');
    // 770 memories, each cited on the 65 wide files: 50,050 rows. getGraph decrypts no memory,
    // so their text is one byte.
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      select ${fx.kenso}, ${wide}, decode('00', 'hex'), 'unreviewed', ${boss.principalId}, 'bulk-' || g
        from generate_series(1, 770) as g`);
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select m.workspace_id, m.id, n.id, 'cited', 0.5
        from memories m
        join nodes n on n.workspace_id = m.workspace_id and n.parent_id = ${wide} and n.deleted_at is null
       where m.workspace_id = ${fx.kenso} and m.dedupe_key like 'bulk-%'`);
    await fx.admin.execute(sql`analyze memories`);
    await fx.admin.execute(sql`analyze memory_targets`);
    expect(770 * 65).toBeGreaterThan(GRAPH_MAX_TARGET_ROWS);

    const reply = await graph(boss, { folder: 'wide' });
    expect(reply.truncated).toBe(true);
    expect(related(reply)).toHaveLength(GRAPH_MAX_RELATED);
    expect(byPath(reply).get('wide/w00.md')?.memories).toBe(772); // 770, all, two
  }, 120_000);
});
