// Task 28 (memory-confidence, D5): GET memories, GET memories/{id} and the MCP read of a memory
// carry confidence, computed when read; recorded use raises it. b@test cannot read clients/acme
// and still gets 404 for a memory there.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('80. S-tier: memories say how sure they are', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let mine = '';
  let hidden = '';
  let agentKey = '';

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    expect((await rest(stack, tokens.admin).post('folders', { path: 'notes' })).status).toBe(201);
    const saved = await rest(stack, tokens.a).post('memories', {
      text: 'Standup moved to 9:30',
      folder: 'notes',
    });
    expect(saved.status).toBe(201);
    mine = saved.body.id;
    const secret = await rest(stack, tokens.a).post('memories', {
      text: 'Acme discount is 12 percent',
      folder: 'clients/acme',
    });
    expect(secret.status).toBe(201);
    hidden = secret.body.id;
    const agent = await rest(stack, tokens.a).post('agents', { name: 'a-claude', owner: 'a@test' });
    const key = await rest(stack, tokens.a).post(`agents/${agent.body.id}/keys`, {});
    agentKey = key.body.key as string;
  });
  afterAll(() => stack?.stop());

  it('GET memories/{id} and GET memories carry confidence', async () => {
    const one = await rest(stack, tokens.b).get(`memories/${mine}`);
    expect(one.status).toBe(200);
    expect(one.body.confidence).toBeGreaterThan(0);
    expect(one.body.confidence).toBeLessThanOrEqual(1);

    const list = await rest(stack, tokens.a).get('memories');
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(2);
    for (const memory of list.body.data as Json[]) {
      expect(typeof memory.confidence).toBe('number');
    }
    expect((await rest(stack, tokens.b).get(`memories/${hidden}`)).status).toBe(404);
  });

  it('recorded use raises it', async () => {
    const before = (await rest(stack, tokens.a).get(`memories/${mine}`)).body.confidence as number;
    // What the usage-rollup job (task 25) writes for 5 reads by 3 principals today.
    await stack.adminSql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, reach, principals, last_used_at)
      select workspace_id, 'memory', id, 5, 3,
             array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()], now()
        from memories where id = ${mine}
      on conflict (workspace_id, item_kind, item_id)
        do update set reads = 5, reach = 3, last_used_at = now()`;
    const after = (await rest(stack, tokens.a).get(`memories/${mine}`)).body.confidence as number;
    expect(after).toBeGreaterThan(before);
  });

  it('the MCP read of a memory carries confidence', async () => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${agentKey}` } },
      }),
    );
    try {
      const read = await client.callTool({ name: 'read', arguments: { id: mine } });
      const [first] = read.content as { type: string; text: string }[];
      const [item] = JSON.parse(first?.text ?? '{}').data as Json[];
      expect(item).toMatchObject({ kind: 'memory', id: mine });
      expect(typeof item?.confidence).toBe('number');
    } finally {
      await client.close();
    }
  });
});
