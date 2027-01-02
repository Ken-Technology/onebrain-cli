// DEV-20542 over HTTP and MCP: GET memories/counts, GET tree's memoryCount, POST memories/move,
// POST memories/archive, the move_memories tool and the workspace's agentsMayWiden. On the kenso
// stack: clients/acme is restricted (the admin and a@test read it), notes is open. A move from
// clients/acme to notes widens the readers.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Rest, rest, type Stack, setupKenso, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let a: Rest;
let b: Rest;
let agentKey = ''; // a key of a-claude, a@test's own agent
let n = 0;

beforeAll(async () => {
  stack = await startStack();
  const tokens = await setupKenso(stack);
  admin = rest(stack, tokens.admin);
  a = rest(stack, tokens.a);
  b = rest(stack, tokens.b);
  expect((await admin.post('folders', { path: 'notes' })).status).toBe(201);
  const agent = await a.post('agents', { name: 'a-claude', owner: 'a@test' });
  expect(agent.status).toBe(201);
  const key = await a.post(`agents/${agent.body.id}/keys`, {});
  expect(key.status).toBe(201);
  agentKey = key.body.key as string;
});
afterAll(() => stack?.stop());

const save = async (as: Rest, folder: string, text = `Fact ${++n} was settled in June`) => {
  const reply = await as.post('memories', { text, folder });
  expect(reply.status).toBe(201);
  return reply.body.id as string;
};

describe('memory counts', () => {
  it('answers memories/counts before memories/{id}, with what the caller may read', async () => {
    await save(a, 'clients/acme');
    await save(a, 'clients/acme');
    await save(a, 'notes');
    const forA = await a.get('memories/counts');
    expect(forA.status).toBe(200);
    expect(forA.body.places).toEqual(
      expect.arrayContaining([
        { folder: 'clients/acme', count: 2 },
        { folder: 'notes', count: 1 },
      ]),
    );
    expect(forA.body.total).toBe(
      forA.body.places.reduce((sum: number, place: { count: number }) => sum + place.count, 0),
    );
    // b@test does not read clients/acme.
    const forB = await b.get('memories/counts');
    expect(forB.body).toEqual({
      total: 1,
      places: [{ folder: 'notes', count: 1 }],
      counting: false,
    });
    expect((await a.get('memories/counts?folder=clients&kind=fact')).body.total).toBe(2);
    expect((await a.get('memories/counts?status=archived')).body.total).toBe(0);
    expect((await b.get('memories/counts?folder=clients/acme')).status).toBe(404);
    expect((await a.get('memories/counts?status=nope')).status).toBe(400);
  });

  it('gives each folder its memoryCount beside fileCount in GET tree with counts', async () => {
    const counted = await a.get('tree?counts=true');
    const byName = Object.fromEntries(
      counted.body.children.map((node: { name: string; memoryCount: number }) => [
        node.name,
        node.memoryCount,
      ]),
    );
    expect(byName).toMatchObject({ clients: 2, notes: 1 });
    const forB = await b.get('tree?counts=true');
    const notes = forB.body.children.find((node: { name: string }) => node.name === 'notes');
    expect(notes).toMatchObject({ memoryCount: 1, fileCount: 0 });
    const plain = await a.get('tree');
    expect(
      plain.body.children.every((node: { memoryCount: null }) => node.memoryCount === null),
    ).toBe(true);
  });
});

describe('POST memories/move', () => {
  it('moves, skips one by one, and refuses a bad body or a missing folder', async () => {
    const one = await save(a, 'notes');
    const missing = '00000000-0000-4000-8000-000000000000';
    const moved = await a.post('memories/move', { ids: [one, missing], to: 'clients/acme' });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({
      moved: 1,
      merged: 0,
      skipped: [{ id: missing, reason: 'not_found' }],
    });
    expect((await a.get(`memories/${one}`)).body.folder).toBe('clients/acme');
    // b@test no longer reads it: its readers are the new folder's.
    expect((await b.get(`memories/${one}`)).status).toBe(404);
    expect((await a.post('memories/move', { ids: [one], to: 'clients/acme' })).body).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: one, reason: 'same_folder' }],
    });
    expect((await a.post('memories/move', { ids: [], to: 'notes' })).status).toBe(400);
    expect((await a.post('memories/move', { ids: [one] })).status).toBe(400);
    expect(
      (
        await a.post('memories/move', {
          ids: Array.from({ length: 201 }, () => missing),
          to: 'notes',
        })
      ).status,
    ).toBe(400);
    expect((await a.post('memories/move', { ids: [one], to: 'nowhere' })).status).toBe(404);
    // b@test cannot see the restricted destination: the same 404.
    expect((await b.post('memories/move', { ids: [one], to: 'clients/acme' })).status).toBe(404);
  });

  it('lets a person widen with manage only, and an agent only with agentsMayWiden', async () => {
    const id = await save(a, 'clients/acme');
    // a@test edits clients/acme but does not manage it.
    expect((await a.post('memories/move', { ids: [id], to: 'notes' })).body).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id, reason: 'forbidden' }],
    });
    const agent = rest(stack, agentKey);
    expect((await agent.post('memories/move', { ids: [id], to: 'notes' })).body.skipped).toEqual([
      { id, reason: 'forbidden' },
    ]);

    expect((await admin.get('/v1/workspaces/kenso')).body.agentsMayWiden).toBe(false);
    expect((await a.patch('/v1/workspaces/kenso', { agentsMayWiden: true })).status).toBe(403);
    const on = await admin.patch('/v1/workspaces/kenso', { agentsMayWiden: true });
    expect(on.status).toBe(200);
    expect(on.body.agentsMayWiden).toBe(true);
    expect((await agent.get('/v1/workspaces/kenso')).body.agentsMayWiden).toBe(true);

    expect((await agent.post('memories/move', { ids: [id], to: 'notes' })).body).toEqual({
      moved: 1,
      merged: 0,
      skipped: [],
    });
    expect((await b.get(`memories/${id}`)).status).toBe(200);
    expect((await admin.patch('/v1/workspaces/kenso', { agentsMayWiden: false })).status).toBe(200);
  });

  it('merges a repeat into the memory already in the folder', async () => {
    const text = 'The offsite budget is 4,000 euros';
    const twin = await save(admin, 'notes', text);
    const mover = await save(admin, 'clients/acme', text);
    expect((await admin.post('memories/move', { ids: [mover], to: 'notes' })).body).toEqual({
      moved: 0,
      merged: 1,
      skipped: [],
    });
    expect((await admin.get(`memories/${mover}`)).body.status).toBe('retired');
    expect((await admin.get(`memories/${twin}`)).body).toMatchObject({
      status: 'unreviewed',
      supersedesId: mover,
    });
  });
});

describe('POST memories/archive', () => {
  it('archives live memories, and restore brings one back', async () => {
    const one = await save(a, 'notes');
    const two = await save(a, 'notes');
    const before = (await a.get('memories/counts?folder=notes')).body.total as number;
    const reply = await a.post('memories/archive', { ids: [one, two, 'nope'] });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ archived: 2, skipped: [{ id: 'nope', reason: 'not_found' }] });
    expect((await a.get('memories/counts?folder=notes')).body.total).toBe(before - 2);
    expect((await a.post('memories/archive', { ids: [one] })).body).toEqual({
      archived: 0,
      skipped: [{ id: one, reason: 'not_live' }],
    });
    expect((await a.post(`memories/${one}/restore`)).body.status).toBe('unreviewed');
    expect((await a.post('memories/archive', { ids: [] })).status).toBe(400);
    // An agent key with the remember scope archives too.
    expect((await rest(stack, agentKey).post('memories/archive', { ids: [one] })).body).toEqual({
      archived: 1,
      skipped: [],
    });
  });
});

describe('the move_memories tool', () => {
  it('answers as the route does', async () => {
    const id = await save(a, 'notes');
    const client = new Client({ name: 'onebrain-test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${agentKey}` } },
      }),
    );
    try {
      const result = await client.callTool({
        name: 'move_memories',
        arguments: { ids: [id, 'nope'], to: 'clients/acme' },
      });
      const text = (result.content as { type: string; text: string }[])[0]?.text ?? 'null';
      expect(JSON.parse(text)).toEqual({
        moved: 1,
        merged: 0,
        skipped: [{ id: 'nope', reason: 'not_found' }],
      });
      const refused = await client.callTool({
        name: 'move_memories',
        arguments: { ids: [id], to: 'nowhere' },
      });
      expect(refused.isError).toBe(true);
      expect(
        JSON.parse((refused.content as { text: string }[])[0]?.text ?? 'null').error.code,
      ).toBe('not_found');
    } finally {
      await client.close();
    }
  });

  it('takes from as the route does, and refuses no ids or more than 200 before it moves any', async () => {
    const id = await save(a, 'notes');
    const client = new Client({ name: 'onebrain-test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${agentKey}` } },
      }),
    );
    const call = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: 'move_memories', arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      };
    try {
      // notes is open and clients/acme restricted: a narrowing move, no agentsMayWiden needed.
      const stale = await call({ ids: [id], to: 'clients/acme', from: 'clients/acme' });
      expect(stale.isError).toBeFalsy();
      expect(JSON.parse(stale.content[0]?.text ?? '')).toEqual({
        moved: 0,
        merged: 0,
        skipped: [{ id, reason: 'elsewhere' }],
      });
      expect((await a.get(`memories/${id}`)).body.folder).toBe('notes');
      for (const ids of [[], Array.from({ length: 201 }, () => id)]) {
        expect((await call({ ids, to: 'clients/acme' })).isError).toBe(true);
      }
      expect((await a.get(`memories/${id}`)).body.folder).toBe('notes');
      const planned = await call({ ids: [id], to: 'clients/acme', from: 'notes' });
      expect(JSON.parse(planned.content[0]?.text ?? '')).toEqual({
        moved: 1,
        merged: 0,
        skipped: [],
      });
      expect((await a.get(`memories/${id}`)).body.folder).toBe('clients/acme');
    } finally {
      await client.close();
    }
  });
});
