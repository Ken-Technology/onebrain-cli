// Memory organization, piece A (DEV-20542), over REST and MCP on a whole stack (from run A2): the counts on
// GET tree and GET memories/counts, POST memories/move for a person and for an agent key (with
// the workspace's agentsMayWiden), the MCP tool move_memories, and POST memories/archive with the
// restore route. The rules themselves have unit tests (packages/domain/test/memories/move.test.ts,
// archive.test.ts, counts.test.ts); the leak probes of these routes are in 61-leaks.test.ts.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('99. memory organization: counts, move and archive', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let adminKey = ''; // a key of admin-claude, an agent of admin@test
  const ids: Record<string, string> = {};

  const as = (token: string) => rest(stack, token);
  const save = async (token: string, text: string, folder: string) => {
    const reply = await as(token).post('memories', { text, folder });
    if (reply.status !== 201) throw new Error(`${text}: ${reply.status}`);
    return reply.body.id as string;
  };
  const folderOf = async (id: string) => (await as(admin).get(`memories/${id}`)).body.folder;
  const count = async (token: string, path: string) => {
    const tree = await as(token).get('tree?counts=true');
    return (tree.body.children as Json[]).find((node) => node.path === path)?.memoryCount;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    for (const path of ['eng', 'eng/infra', 'sales']) {
      const made = await as(admin).post('folders', { path });
      if (made.status !== 201) throw new Error(`${path}: ${made.status}`);
    }
    const agent = await as(admin).post('agents', { name: 'admin-claude', owner: 'admin@test' });
    const key = await as(admin).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status} ${JSON.stringify(key.body)}`);
    adminKey = key.body.key as string;
    ids.hono = await save(a, 'The API runs on Hono', 'eng');
    ids.relays = await save(a, 'The farm sits behind two relays', 'eng/infra');
    ids.rsync = await save(a, 'The old deploy used rsync', 'eng/infra');
    ids.renewal = await save(a, 'Acme renews every March', 'clients/acme');
    ids.budget = await save(a, 'Acme has a budget of forty seats', 'clients/acme');
    ids.tool = await save(a, 'Acme signs with a wet signature', 'clients/acme');
    await stack.runJobs(); // the chunk jobs: each memory is indexed where it is
  });
  afterAll(() => stack?.stop());

  it('GET tree with counts gives each folder its live memories at any depth, and GET memories/counts the totals', async () => {
    expect(await count(a, 'eng')).toBe(3);
    expect(await count(a, 'sales')).toBe(0);
    const all = await as(a).get('memories/counts');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(6);
    // Each folder that itself holds some; GET tree sums them at any depth.
    expect(all.body.places).toEqual(
      expect.arrayContaining([
        { folder: 'eng', count: 1 },
        { folder: 'eng/infra', count: 2 },
        { folder: 'clients/acme', count: 3 },
      ]),
    );
    const infra = await as(a).get('memories/counts?folder=eng/infra');
    expect(infra.body).toEqual({
      total: 2,
      places: [{ folder: 'eng/infra', count: 2 }],
      counting: false,
    });
    expect((await as(a).get('memories/counts?folder=nowhere')).status).toBe(404);
  });

  it('POST memories/move moves memories for a person, with the counts and the search following', async () => {
    const moved = await as(a).post('memories/move', {
      ids: [ids.hono, ids.relays, ids.hono, '00000000-0000-4000-8000-000000000000'],
      to: 'sales',
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({
      moved: 2,
      merged: 0,
      skipped: [{ id: '00000000-0000-4000-8000-000000000000', reason: 'not_found' }],
    });
    expect(await folderOf(ids.hono as string)).toBe('sales');
    expect(await count(a, 'eng')).toBe(1);
    expect(await count(a, 'sales')).toBe(2);
    // The search reads access and folder from the chunk rows: they moved with the memory.
    await stack.runJobs();
    const find = async (folder: string) =>
      (await as(a).post('search', { query: 'Hono API', kinds: ['memory'], folder })).body.data.map(
        (hit: Json) => hit.id,
      );
    expect(await find('sales')).toContain(ids.hono);
    expect(await find('eng')).not.toContain(ids.hono);
    // Again: already there.
    const again = await as(a).post('memories/move', { ids: [ids.hono], to: 'sales' });
    expect(again.body).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: ids.hono, reason: 'same_folder' }],
    });
  });

  it('refuses a body with no ids, with more than 200, or with no folder', async () => {
    const many = Array.from(
      { length: 201 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    for (const body of [
      { ids: [], to: 'sales' },
      { ids: many, to: 'sales' },
      { ids: [ids.hono] },
    ]) {
      const reply = await as(a).post('memories/move', body);
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe('invalid_request');
    }
    expect((await as(a).post('memories/archive', { ids: [] })).status).toBe(400);
    expect((await as(a).post('memories/archive', { ids: many })).status).toBe(400);
    expect((await as(a).post('memories/move', { ids: [ids.hono], to: 'nowhere' })).status).toBe(
      404,
    );
  });

  it('a move that lets more people read needs manage from a person, and agentsMayWiden from an agent key', async () => {
    // clients/acme is restricted; eng is open. a@test writes clients/acme but does not manage it.
    const refused = { moved: 0, merged: 0 };
    const byEditor = await as(a).post('memories/move', { ids: [ids.renewal], to: 'eng' });
    expect(byEditor.body).toEqual({
      ...refused,
      skipped: [{ id: ids.renewal, reason: 'forbidden' }],
    });
    // The agent key of an admin: refused while the setting is off, which is how a workspace starts.
    expect((await as(admin).get('/v1/workspaces/kenso')).body.agentsMayWiden).toBe(false);
    const byKey = await as(adminKey).post('memories/move', { ids: [ids.renewal], to: 'eng' });
    expect(byKey.status).toBe(200);
    expect(byKey.body).toEqual({
      ...refused,
      skipped: [{ id: ids.renewal, reason: 'forbidden' }],
    });
    expect(await folderOf(ids.renewal as string)).toBe('clients/acme');
    // The person who manages the folder may.
    const byAdmin = await as(admin).post('memories/move', { ids: [ids.renewal], to: 'eng' });
    expect(byAdmin.body).toEqual({ moved: 1, merged: 0, skipped: [] });

    // Only an admin who is a person turns the setting on.
    expect((await as(a).patch('/v1/workspaces/kenso', { agentsMayWiden: true })).status).toBe(403);
    expect(
      (await as(adminKey).patch('/v1/workspaces/kenso', { agentsMayWiden: true })).status,
    ).toBe(403);
    const on = await as(admin).patch('/v1/workspaces/kenso', { agentsMayWiden: true });
    expect(on.status).toBe(200);
    expect(on.body.agentsMayWiden).toBe(true);
    const allowed = await as(adminKey).post('memories/move', { ids: [ids.budget], to: 'eng' });
    expect(allowed.body).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await folderOf(ids.budget as string)).toBe('eng');
  });

  it('the MCP tool move_memories answers as the route does', async () => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${adminKey}` } },
      }),
    );
    try {
      const result = (await client.callTool({
        name: 'move_memories',
        arguments: { ids: [ids.tool, ids.budget], to: 'eng' },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
        moved: 1,
        merged: 0,
        skipped: [{ id: ids.budget, reason: 'same_folder' }],
      });
      expect(await folderOf(ids.tool as string)).toBe('eng');
    } finally {
      await client.close();
    }
    const off = await as(admin).patch('/v1/workspaces/kenso', { agentsMayWiden: false });
    expect(off.body.agentsMayWiden).toBe(false);
  });

  it('POST memories/archive takes memories out of the live set, for a person and an agent key, and the restore route brings one back', async () => {
    const before = (await as(a).get('memories/counts?folder=eng/infra')).body.total;
    const archived = await as(a).post('memories/archive', {
      ids: [ids.rsync, '00000000-0000-4000-8000-000000000000'],
    });
    expect(archived.status).toBe(200);
    expect(archived.body).toEqual({
      archived: 1,
      skipped: [{ id: '00000000-0000-4000-8000-000000000000', reason: 'not_found' }],
    });
    expect((await as(a).get(`memories/${ids.rsync}`)).body).toMatchObject({ status: 'archived' });
    expect((await as(a).get('memories/counts?folder=eng/infra')).body.total).toBe(before - 1);
    const again = await as(adminKey).post('memories/archive', { ids: [ids.rsync, ids.tool] });
    expect(again.body).toEqual({
      archived: 1,
      skipped: [{ id: ids.rsync, reason: 'not_live' }],
    });
    const restored = await as(a).post(`memories/${ids.rsync}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ status: 'unreviewed', folder: 'eng/infra' });
    expect((await as(a).get('memories/counts?folder=eng/infra')).body.total).toBe(before);
  });

  it('records one memory.move and one memory.archive event per call', async () => {
    const rows = await stack.adminSql`
      select action, count(*)::int as n from audit_events
       where action in ('memory.move', 'memory.archive') group by action order by action`;
    // The calls above that reached the domain: two archives, and eight moves (four by a@test, one
    // of them the 404, which records nothing; two by admin@test's key over REST, one by
    // admin@test, one through MCP).
    expect(rows.map((row) => [row.action, row.n])).toEqual([
      ['memory.archive', 2],
      ['memory.move', 7],
    ]);
  });

  // `from`: a bulk filing plans from an export and sends each call with the folder its memories
  // were exported from. A memory no longer live and directly there is skipped as elsewhere.
  describe('with from', () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    // As a@test, who reads its own memory with no folder.
    const statusOf = async (id: string) => (await as(a).get(`memories/${id}`)).body.status;
    const nodeId = async (path: string) => {
      const [node] = await stack.adminSql`
        select n.id from nodes n join workspaces w on w.id = n.workspace_id
         where w.slug = 'kenso' and n.path = ${path} and n.deleted_at is null`;
      return node?.id as string;
    };
    /**
     * Holds the memory's row while `send` waits for it in the API, then changes it with `change`
     * (another call's move or archive) and lets the API go on: answers what the API answered.
     */
    const overtaken = async (
      id: string,
      change: (tx: Stack['adminSql']) => Promise<unknown>,
      send: () => Promise<{ status: number; body: Json }>,
    ) => {
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      let go = () => {};
      const released = new Promise<void>((resolve) => {
        go = resolve;
      });
      const other = stack.adminSql.begin(async (tx) => {
        await tx`select id from memories where id = ${id} for update`;
        holding();
        await released;
        await change(tx as unknown as Stack['adminSql']);
      });
      await held;
      const sent = send();
      for (let tries = 0; tries < 400; tries++) {
        const [waiting] = await stack.adminSql`
          select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`;
        if ((waiting?.n ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      go();
      await other;
      return sent;
    };

    beforeAll(async () => {
      const board = await as(admin).post('folders', { path: 'board', access: 'restricted' });
      if (board.status !== 201) throw new Error(`board: ${board.status}`);
      ids.boardNote = await save(admin, 'The board meets each quarter', 'board');
      ids.planned = await save(a, 'The planned memory stays in sales until filed', 'sales');
      ids.byHand = await save(a, 'Someone filed this one by hand', 'sales');
      ids.shelved = await save(a, 'Someone archived this one by hand', 'sales');
      ids.toArchive = await save(a, 'This one is archived by the plan', 'sales');
      ids.raced = await save(a, 'This one moves while the plan waits', 'sales');
      ids.racedArchive = await save(a, 'This one moves before the plan archives it', 'sales');
      const mine = await as(a).post('memories', { text: 'A note a keeps to themselves' });
      if (mine.status !== 201) throw new Error(`mine: ${mine.status}`);
      ids.mine = mine.body.id as string;
      // What a person did after the export: one filed by hand, one archived.
      expect(
        (await as(admin).post('memories/move', { ids: [ids.byHand], to: 'eng' })).body,
      ).toEqual({ moved: 1, merged: 0, skipped: [] });
      expect((await as(admin).post('memories/archive', { ids: [ids.shelved] })).body).toEqual({
        archived: 1,
        skipped: [],
      });
    });

    it('POST memories/move moves only what is live and directly in from', async () => {
      const reply = await as(a).post('memories/move', {
        ids: [ids.planned, ids.byHand, ids.shelved, ids.mine, missing],
        to: 'eng/infra',
        from: 'sales',
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        moved: 1,
        merged: 0,
        skipped: [
          { id: ids.byHand, reason: 'elsewhere' },
          { id: ids.shelved, reason: 'elsewhere' },
          { id: ids.mine, reason: 'elsewhere' },
          { id: missing, reason: 'not_found' },
        ],
      });
      expect(await folderOf(ids.planned as string)).toBe('eng/infra');
      expect(await folderOf(ids.byHand as string)).toBe('eng');
      expect(await folderOf(ids.shelved as string)).toBe('sales');
      expect(await statusOf(ids.shelved as string)).toBe('archived');
    });

    it('POST memories/move answers a from the caller cannot read as one that does not exist', async () => {
      const send = (from: string) =>
        as(a).post('memories/move', { ids: [ids.toArchive, ids.boardNote], to: 'eng', from });
      const unreadable = await send('board');
      expect(unreadable.status).toBe(200);
      expect(unreadable.body).toEqual({
        moved: 0,
        merged: 0,
        skipped: [
          { id: ids.toArchive, reason: 'elsewhere' },
          { id: ids.boardNote, reason: 'not_found' },
        ],
      });
      expect((await send('nowhere')).body).toEqual(unreadable.body);
      expect(await folderOf(ids.toArchive as string)).toBe('sales');
    });

    it('POST memories/move skips as elsewhere a memory another call moves while it waits for the row', async () => {
      const infra = await nodeId('eng/infra');
      const reply = await overtaken(
        ids.raced as string,
        (tx) => tx`update memories set folder_node_id = ${infra} where id = ${ids.raced as string}`,
        () => as(a).post('memories/move', { ids: [ids.raced], to: 'eng', from: 'sales' }),
      );
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        moved: 0,
        merged: 0,
        skipped: [{ id: ids.raced, reason: 'elsewhere' }],
      });
      expect(await folderOf(ids.raced as string)).toBe('eng/infra');
    });

    it('POST memories/archive archives only what is live and directly in from', async () => {
      const reply = await as(a).post('memories/archive', {
        ids: [ids.toArchive, ids.byHand, ids.shelved, ids.mine, missing],
        from: 'sales',
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        archived: 1,
        skipped: [
          { id: ids.byHand, reason: 'elsewhere' },
          { id: ids.shelved, reason: 'elsewhere' },
          { id: ids.mine, reason: 'elsewhere' },
          { id: missing, reason: 'not_found' },
        ],
      });
      expect(await statusOf(ids.toArchive as string)).toBe('archived');
      expect(await statusOf(ids.byHand as string)).toBe('unreviewed');
      expect(await statusOf(ids.mine as string)).toBe('unreviewed');
    });

    it('POST memories/archive answers a from the caller cannot read as one that does not exist', async () => {
      const send = (from: string) =>
        as(a).post('memories/archive', { ids: [ids.racedArchive, ids.boardNote], from });
      const unreadable = await send('board');
      expect(unreadable.status).toBe(200);
      expect(unreadable.body).toEqual({
        archived: 0,
        skipped: [
          { id: ids.racedArchive, reason: 'elsewhere' },
          { id: ids.boardNote, reason: 'not_found' },
        ],
      });
      expect((await send('nowhere')).body).toEqual(unreadable.body);
      expect(await statusOf(ids.racedArchive as string)).toBe('unreviewed');
    });

    it('POST memories/archive skips as elsewhere a memory another call moves while it waits for the row', async () => {
      const eng = await nodeId('eng');
      const reply = await overtaken(
        ids.racedArchive as string,
        (tx) =>
          tx`update memories set folder_node_id = ${eng} where id = ${ids.racedArchive as string}`,
        () => as(a).post('memories/archive', { ids: [ids.racedArchive], from: 'sales' }),
      );
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        archived: 0,
        skipped: [{ id: ids.racedArchive, reason: 'elsewhere' }],
      });
      expect(await folderOf(ids.racedArchive as string)).toBe('eng');
      expect(await statusOf(ids.racedArchive as string)).toBe('unreviewed');
    });
  });
});
