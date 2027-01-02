import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// GET graph and GET graph/memories (web 73) on a running stack. setupKenso: clients/acme is
// restricted and granted to acme-team, which holds a@test and not b@test. The memory_targets rows
// the loop would write are written here with the admin connection, as the loop tests do.
/** zz, a label and 12 random lowercase letters, as the leak pack makes them: redaction leaves them alone. */
const marker = (label: string) =>
  `zz${label}${Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')}`;
const M = {
  acme: marker('acmememory'),
  open: marker('openmemory'),
  private: marker('privmemory'),
};

describe('98. GET graph draws what the caller may read; GET graph/memories lists what bears on a node', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  const ids: Record<string, string> = {};
  const mem = { acme: '', open: '', private: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const ok = (what: string, reply: Reply, status: number) => {
      if (reply.status !== status) {
        throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
      }
    };
    ok('folder', await rest(stack, admin).post('folders', { path: 'notes' }), 201);
    for (const path of ['notes/x.md', 'notes/y.md']) {
      ok(
        path,
        await rest(stack, admin).put('files', { path, body: `# ${path}`, baseVersion: 0 }),
        200,
      );
    }
    const save = async (token: string, body: Json) => {
      const reply = await rest(stack, token).post('memories', body);
      ok('remember', reply, 201);
      return reply.body.id as string;
    };
    mem.acme = await save(a, { text: `Acme ${M.acme}`, folder: 'clients/acme' });
    mem.open = await save(b, { text: `Notes ${M.open}`, folder: 'notes' });
    mem.private = await save(a, { text: `Mine ${M.private}` });
    for (const path of [
      'clients/acme',
      'clients/acme/overview.md',
      'notes',
      'notes/x.md',
      'notes/y.md',
    ]) {
      const [row] = await stack.adminSql`
        select id::text as id from nodes
         where path = ${path} and visibility = 'workspace' and deleted_at is null`;
      ids[path] = row?.id as string;
    }
    // targeted_at keeps the loop's own target search off these memories, as the loop tests do.
    await stack.adminSql`update memories set targeted_at = now() where id in ${stack.adminSql(Object.values(mem))}`;
    const cite = (memoryId: string, paths: string[], score: number) => stack.adminSql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select n.workspace_id, ${memoryId}::uuid, n.id, 'cited', ${score}
        from nodes n
       where n.path in ${stack.adminSql(paths)} and n.visibility = 'workspace' and n.deleted_at is null
      on conflict (memory_id, node_id) do update set state = 'cited', score = excluded.score`;
    await cite(mem.acme, ['clients/acme/overview.md', 'notes/x.md'], 0.9);
    await cite(mem.open, ['notes/x.md', 'notes/y.md'], 0.8);
    await cite(mem.private, ['notes/x.md', 'notes/y.md'], 0.7);
  }, 120_000);
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const pathsOf = (reply: Reply) => (reply.body.nodes as Json[]).map((node) => node.path as string);
  const relatedOf = (reply: Reply) =>
    (reply.body.edges as Json[]).filter((edge) => edge.kind === 'related');
  const pair = (x: string, y: string, weight: number) => {
    const [from, to] = [ids[x] as string, ids[y] as string].sort();
    return { from, to, kind: 'related', weight };
  };

  it('GET graph as b@test: notes and its two files with one related edge, nothing of clients/acme', async () => {
    const reply = await as(b).get('graph');
    expect(reply.status).toBe(200);
    expect(pathsOf(reply)).toEqual(expect.arrayContaining(['notes', 'notes/x.md', 'notes/y.md']));
    expect(relatedOf(reply)).toEqual([pair('notes/x.md', 'notes/y.md', 1)]);
    const x = (reply.body.nodes as Json[]).find((node) => node.path === 'notes/x.md');
    expect(x.memories).toBe(1); // b@test's own; the acme and private memories are not b@test's to read
    const text = JSON.stringify(reply.body);
    for (const hidden of [
      'clients/acme',
      ids['clients/acme'] as string,
      ids['clients/acme/overview.md'] as string,
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it('GET graph as a@test: clients/acme is drawn, and the private memory weighs for a@test only', async () => {
    const reply = await as(a).get('graph');
    expect(pathsOf(reply)).toEqual(
      expect.arrayContaining(['clients/acme', 'clients/acme/overview.md', 'notes/x.md']),
    );
    expect(relatedOf(reply)).toEqual([
      pair('notes/x.md', 'notes/y.md', 2),
      pair('clients/acme/overview.md', 'notes/x.md', 1),
    ]);
    const byAdmin = relatedOf(await as(admin).get('graph'));
    expect(byAdmin).toHaveLength(2);
    expect(byAdmin).toContainEqual(pair('notes/x.md', 'notes/y.md', 1));
    expect(byAdmin).toContainEqual(pair('clients/acme/overview.md', 'notes/x.md', 1));
  });

  it('GET graph with a folder b@test cannot read answers exactly as a folder that does not exist', async () => {
    const hidden = await as(b).get('graph?folder=clients/acme');
    const missing = await as(b).get('graph?folder=clients/nothing');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(JSON.stringify(hidden.body).replaceAll('clients/acme', '<typed>')).toBe(
      JSON.stringify(missing.body).replaceAll('clients/nothing', '<typed>'),
    );
  });

  it('GET graph/memories as b@test lists the notes memory on x.md, and a hidden node answers as a missing one', async () => {
    const listed = await as(b).get(`graph/memories?node=${ids['notes/x.md']}`);
    expect(listed.status).toBe(200);
    expect((listed.body.data as Json[]).map((memory) => memory.id)).toEqual([mem.open]);
    expect(listed.body.data[0].text).toBe(`Notes ${M.open}`);
    expect(JSON.stringify(listed.body)).not.toContain(M.acme);
    expect(JSON.stringify(listed.body)).not.toContain(M.private);
    const hidden = await as(b).get(`graph/memories?node=${ids['clients/acme/overview.md']}`);
    const missing = await as(b).get(`graph/memories?node=${randomUUID()}`);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.body).toEqual(missing.body);
  });

  it('GET graph/memories as a@test: best score first, the private memory included', async () => {
    const listed = await as(a).get(`graph/memories?node=${ids['notes/x.md']}`);
    expect(listed.status).toBe(200);
    expect((listed.body.data as Json[]).map((memory) => memory.id)).toEqual([
      mem.acme,
      mem.open,
      mem.private,
    ]);
  });

  it('refuses a limit outside its range', async () => {
    expect((await as(a).get('graph?limit=10')).status).toBe(400);
    expect((await as(a).get('graph?limit=1001')).status).toBe(400);
    expect((await as(a).get(`graph/memories?node=${ids['notes/x.md']}&limit=51`)).status).toBe(400);
  });

  it('the audit events count what the caller saw and hold no text', async () => {
    const bId = (await as(b).get('/v1/me')).body.principal.id as string;
    await as(b).get('graph');
    await as(b).get(`graph/memories?node=${ids['notes/x.md']}`);
    for (const action of ['tree.graph', 'tree.graph.memories']) {
      const events = await as(admin).get(`audit?action=${action}&limit=200`);
      expect(events.status).toBe(200);
      const byB = (events.body.data as Json[]).filter(
        (event) => event.actor.id === bId && event.action === action,
      );
      expect(byB.length, action).toBeGreaterThan(0);
      const text = JSON.stringify(events.body);
      for (const m of [M.acme, M.open, M.private]) expect(text).not.toContain(m);
    }
  });
});
