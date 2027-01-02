// Task 57 (why, D35): GET memories/{id} and GET files carry a why block - tier, corroboration,
// confidence and its parts, sources, use and links - and a why names nothing the caller cannot
// read: b@test cannot read clients/acme, so it gets 404 there, and a link from a memory it reads
// to one in clients/acme is left out of its why. The MCP read of a memory or a file carries the
// same why as the REST read (task 85).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const PARTS = ['corroboration', 'outcomes', 'overdue', 'reach', 'tier', 'use', 'verification'];

describe('80. S-tier: why', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let open = '';
  let hidden = '';

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    expect((await rest(stack, tokens.admin).post('folders', { path: 'notes' })).status).toBe(201);
    const saved = await rest(stack, tokens.a).post('memories', {
      text: 'Standup moved to 9:30',
      folder: 'notes',
    });
    open = saved.body.id;
    const secret = await rest(stack, tokens.a).post('memories', {
      text: 'Acme standup is at 10',
      folder: 'clients/acme',
    });
    hidden = secret.body.id;
    const [low, high] = [open, hidden].sort();
    await stack.adminSql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      select workspace_id, ${low as string}, ${high as string}, 'contradicts', author_principal_id
        from memories where id = ${open}`;
  });
  afterAll(() => stack?.stop());

  it('GET memories/{id} carries a why block', async () => {
    const reply = await rest(stack, tokens.a).get(`memories/${open}`);
    expect(reply.status).toBe(200);
    const why = reply.body.why as Json;
    expect(why.tier).toBeGreaterThanOrEqual(1);
    expect(why.corroboration).toBeGreaterThanOrEqual(1);
    expect(why.confidence).toBeGreaterThanOrEqual(0);
    expect(why.confidence).toBeLessThanOrEqual(1);
    expect(Object.keys(why.parts).sort()).toEqual(PARTS);
    expect(why.sources.length).toBeGreaterThanOrEqual(1);
    for (const source of why.sources as Json[]) {
      expect(source).toMatchObject({ sourceId: expect.any(String), kind: expect.any(String) });
    }
    expect(why.use).toMatchObject({ shown: 0, cited: 0 });
    expect(why.links).toEqual([{ id: hidden, type: 'contradicts' }]);
  });

  it('a why names nothing the caller cannot read', async () => {
    const forB = await rest(stack, tokens.b).get(`memories/${open}`);
    expect(forB.status).toBe(200);
    expect(forB.body.why.links).toEqual([]);
    expect(JSON.stringify(forB.body)).not.toContain(hidden);
    const missing = await rest(stack, tokens.b).get(
      `memories/00000000-0000-4000-8000-000000000000`,
    );
    const secret = await rest(stack, tokens.b).get(`memories/${hidden}`);
    expect(secret.status).toBe(404);
    expect(secret.body).toEqual(missing.body);
  });

  it('GET files carries a why block for a file', async () => {
    const reply = await rest(stack, tokens.a).get(`files?path=${encodeURIComponent(OVERVIEW)}`);
    expect(reply.status).toBe(200);
    expect(reply.body.why).toMatchObject({ tier: 1, corroboration: 1, links: [] });
    expect(Object.keys(reply.body.why.parts).sort()).toEqual(PARTS);
    expect(
      (await rest(stack, tokens.b).get(`files?path=${encodeURIComponent(OVERVIEW)}`)).status,
    ).toBe(404);
  });

  it('the MCP read of a memory and of a file carries the same why as REST (task 85)', async () => {
    const agent = await rest(stack, tokens.a).post('agents', { name: 'a-claude', owner: 'a@test' });
    const key = (await rest(stack, tokens.a).post(`agents/${agent.body.id}/keys`, {})).body
      .key as string;
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    // A read is one use, so the use block and the confidence it feeds may move between reads.
    const steady = (why: Json) => ({
      tier: why.tier,
      corroboration: why.corroboration,
      sources: why.sources,
      links: why.links,
      parts: Object.keys(why.parts).sort(),
    });
    const readOne = async (args: Record<string, string>) => {
      const read = await client.callTool({ name: 'read', arguments: args });
      const [first] = read.content as { type: string; text: string }[];
      return (JSON.parse(first?.text ?? '{}').data as Json[])[0] as Json;
    };
    try {
      const memory = await readOne({ id: open });
      expect(memory).toMatchObject({ kind: 'memory', id: open });
      const memoryRest = (await rest(stack, key).get(`memories/${open}`)).body.why as Json;
      expect(steady(memory.why)).toEqual(steady(memoryRest));
      expect(memory.why.links).toEqual([{ id: hidden, type: 'contradicts' }]);
      expect(memory.why.use).toMatchObject({
        shown: expect.any(Number),
        reads: expect.any(Number),
      });

      const file = await readOne({ path: OVERVIEW });
      expect(file).toMatchObject({ kind: 'file', path: OVERVIEW });
      const fileRest = (await rest(stack, key).get(`files?path=${encodeURIComponent(OVERVIEW)}`))
        .body.why as Json;
      expect(steady(file.why)).toEqual(steady(fileRest));
      expect(file.why).toMatchObject({ tier: 1, corroboration: 1, links: [] });
    } finally {
      await client.close();
    }
  });
});
