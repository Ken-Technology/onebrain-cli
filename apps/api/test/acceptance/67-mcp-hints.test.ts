// Step 20 of the hardening acceptance test (AMEM-105): an MCP client signed in with a key of
// b-claude lists seven tools, each with readOnlyHint, destructiveHint and idempotentHint as
// booleans. write is not listed (DEV-32642).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

/** The spec's table under AMEM-105: [readOnlyHint, destructiveHint, idempotentHint]. */
const TABLE: Record<string, [boolean, boolean, boolean]> = {
  search: [true, false, true],
  read: [true, false, true],
  list: [true, false, true],
  remember: [false, false, true],
  forget: [false, true, false],
  move_memories: [false, true, true], // DEV-20542
  folder_map: [true, false, true], // DEV-20545
};

describe('hardening: MCP tool hints (step 20)', () => {
  let stack: Stack;
  let keyB = '';

  beforeAll(async () => {
    stack = await startStack();
    const { b } = await setupKenso(stack);
    // setupKenso makes no agent: b@test makes b-claude and mints its key, as 02-kenso.test.ts does.
    const agent = await rest(stack, b).post('agents', { name: 'b-claude', owner: 'b@test' });
    expect(agent.status).toBe(201);
    const key = await rest(stack, b).post(`agents/${agent.body.id}/keys`, {});
    expect(key.status).toBe(201);
    keyB = key.body.key as string;
  });
  afterAll(() => stack?.stop());

  it('20. an MCP client with a key of b-claude lists seven tools, each with readOnlyHint, destructiveHint and idempotentHint as booleans, with the values of the table', async () => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${keyB}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'search',
        'read',
        'list',
        'remember',
        'forget',
        'move_memories',
        'folder_map',
      ]);
      // Each tool's three hints as the client received them. Every value in TABLE is a boolean, so
      // a missing hint (undefined) or a string fails here as surely as a wrong value.
      const seen = Object.fromEntries(
        tools.map((tool) => {
          const hints = (tool.annotations ?? {}) as Record<string, unknown>;
          return [tool.name, [hints.readOnlyHint, hints.destructiveHint, hints.idempotentHint]];
        }),
      );
      expect(seen).toEqual(TABLE);
    } finally {
      await client.close();
    }
  });
});
