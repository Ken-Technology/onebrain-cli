// Task 26 (feedback, D21): POST feedback, the MCP search and read feedback arguments. Ends the
// 501 of the operation POST feedback (probed-elsewhere.ts) and holds its leak probe: b@test cannot
// read clients/acme, and gets for its memory and its file exactly the answer of a missing id.
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';

describe('80. S-tier: feedback', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let memoryId = '';
  let overviewId = '';
  let agentId = '';
  let agentKey = '';

  const events = async () =>
    (
      await stack.adminSql`select item_kind, item_id, principal_id, event from usage_events
                            where event like 'feedback_%' order by at, id`
    ).map((row) => ({ ...row }));

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const saved = await rest(stack, tokens.a).post('memories', {
      text: 'Acme pays by invoice',
      folder: 'clients/acme',
    });
    expect(saved.status).toBe(201);
    memoryId = saved.body.id;
    await stack.runJobs(); // the memory's chunks, so search finds it
    const [node] = await stack.adminSql`select n.id from nodes n join workspaces w
      on w.id = n.workspace_id where w.slug = 'kenso' and n.path = ${OVERVIEW}`;
    overviewId = node?.id as string;
    const agent = await rest(stack, tokens.a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    agentId = agent.body.id;
    const key = await rest(stack, tokens.a).post(`agents/${agentId}/keys`, {});
    expect(key.status).toBe(201);
    agentKey = key.body.key as string;
  });
  afterAll(() => stack?.stop());

  it('POST feedback records the verdict under the caller and audits feedback.give', async () => {
    await stack.adminSql`delete from usage_events`;
    const useful = await rest(stack, tokens.a).post('feedback', {
      kind: 'memory',
      id: memoryId,
      verdict: 'useful',
    });
    expect(useful.status).toBe(204);
    const wrong = await rest(stack, tokens.a).post('feedback', {
      kind: 'file',
      id: overviewId,
      verdict: 'wrong',
    });
    expect(wrong.status).toBe(204);
    const [a] = await stack.adminSql`select id from principals where email = 'a@test'`;
    expect(await events()).toEqual([
      { item_kind: 'memory', item_id: memoryId, principal_id: a?.id, event: 'feedback_useful' },
      { item_kind: 'file', item_id: overviewId, principal_id: a?.id, event: 'feedback_wrong' },
    ]);
    const [audit] = await stack.adminSql`select action, detail from audit_events
                                          order by seq desc limit 1`;
    expect(audit).toMatchObject({
      action: 'feedback.give',
      detail: { kind: 'file', verdict: 'wrong' },
    });
  });

  it('POST feedback leaks nothing: a hidden item answers as a missing one', async () => {
    await stack.adminSql`delete from usage_events`;
    const missing = await rest(stack, tokens.b).post('feedback', {
      kind: 'memory',
      id: randomUUID(),
      verdict: 'useful',
    });
    expect(missing.status).toBe(404);
    for (const body of [
      { kind: 'memory', id: memoryId, verdict: 'useful' },
      { kind: 'file', id: overviewId, verdict: 'wrong' },
    ]) {
      const hidden = await rest(stack, tokens.b).post('feedback', body);
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual(missing.body);
    }
    expect(await events()).toEqual([]);
    const bad = await rest(stack, tokens.a).post('feedback', {
      kind: 'memory',
      id: memoryId,
      verdict: 'maybe',
    });
    expect(bad.status).toBe(400);
  });

  it('the MCP search and read tools take feedback, recorded under the agent', async () => {
    await stack.adminSql`delete from usage_events`;
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${agentKey}` } },
      }),
    );
    try {
      const found = await client.callTool({
        name: 'search',
        arguments: {
          query: 'acme invoice',
          feedback: { id: memoryId, kind: 'memory', verdict: 'not_relevant' },
        },
      });
      expect(found.isError).toBeFalsy();
      const [first] = found.content as { type: string; text: string }[];
      const items: Json[] = JSON.parse(first?.text ?? '{}').data ?? [];
      expect(items.length).toBeGreaterThan(0);
      const read = await client.callTool({
        name: 'read',
        arguments: { id: memoryId, feedback: 'wrong' },
      });
      expect(read.isError).toBeFalsy();
      const file = await client.callTool({
        name: 'read',
        arguments: { path: OVERVIEW, feedback: 'useful' },
      });
      expect(file.isError).toBeFalsy();
    } finally {
      await client.close();
    }
    expect(await events()).toEqual([
      {
        item_kind: 'memory',
        item_id: memoryId,
        principal_id: agentId,
        event: 'feedback_not_relevant',
      },
      { item_kind: 'memory', item_id: memoryId, principal_id: agentId, event: 'feedback_wrong' },
      { item_kind: 'file', item_id: overviewId, principal_id: agentId, event: 'feedback_useful' },
    ]);
  });

  it('a paused key still searches and reads with a verdict, which records nothing; POST feedback answers 403', async () => {
    await stack.adminSql`delete from usage_events`;
    // A second key of the agent, paused as the large-deletion guard pauses one.
    const made = await rest(stack, tokens.a).post(`agents/${agentId}/keys`, {});
    expect(made.status).toBe(201);
    const pausedKey = made.body.key as string;
    await stack.adminSql`update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
                          where key_id = ${made.body.keyId}`;
    const refused = await rest(stack, pausedKey).post('feedback', {
      kind: 'memory',
      id: memoryId,
      verdict: 'useful',
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'key_paused', reason: 'large_deletions' });
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${pausedKey}` } },
      }),
    );
    const idOf = (result: unknown) => {
      const [first] = (result as { content: { type: string; text: string }[] }).content;
      return JSON.parse(first?.text ?? '{}').data?.[0]?.id;
    };
    try {
      const found = await client.callTool({
        name: 'search',
        arguments: {
          query: 'acme invoice',
          feedback: { id: memoryId, kind: 'memory', verdict: 'not_relevant' },
        },
      });
      expect(found.isError).toBeFalsy();
      const [first] = found.content as { type: string; text: string }[];
      const items: Json[] = JSON.parse(first?.text ?? '{}').data ?? [];
      expect(items.map((item) => item.id)).toContain(memoryId);
      const read = await client.callTool({
        name: 'read',
        arguments: { id: memoryId, feedback: 'wrong' },
      });
      expect(read.isError).toBeFalsy();
      expect(idOf(read)).toBe(memoryId);
      const file = await client.callTool({
        name: 'read',
        arguments: { path: OVERVIEW, feedback: 'useful' },
      });
      expect(file.isError).toBeFalsy();
      expect(idOf(file)).toBe(overviewId);
    } finally {
      await client.close();
    }
    expect(await events()).toEqual([]);
  });
});
