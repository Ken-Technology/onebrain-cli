// AMEM-105: every MCP tool declares its hints in tools/list. A tool with no row in TABLE fails
// here until someone adds one, here and in acceptance/67-mcp-hints.test.ts.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, startStack } from '../acceptance/helpers.ts';

/**
 * The spec's table (AMEM-105): [readOnlyHint, destructiveHint, idempotentHint] for each tool.
 * openWorldHint is false on all: no tool reaches outside One Brain. write is called by name and
 * not listed (DEV-32642), so it has no row.
 */
const TABLE: Record<string, [boolean, boolean, boolean]> = {
  search: [true, false, true],
  read: [true, false, true],
  list: [true, false, true],
  remember: [false, false, true],
  forget: [false, true, false],
  move_memories: [false, true, true], // DEV-20542
  folder_map: [true, false, true], // DEV-20545
  message: [false, false, false], // DEV-33602, listed while the workspace has messages on
};
const THREE = ['readOnlyHint', 'destructiveHint', 'idempotentHint'] as const;

type ToolResult = { content: unknown; isError?: boolean };
const payload = (result: ToolResult) =>
  JSON.parse((result.content as { type: string; text: string }[])[0]?.text ?? 'null');

let stack: Stack;
let client: Client;

beforeAll(async () => {
  stack = await startStack();
  // Bootstrap makes kenso admin@test's current workspace, which a person's MCP sign-in needs.
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const token = await stack.token('admin@test');
  const on = await rest(stack, token).patch('/v1/workspaces/kenso', { agentMessages: true });
  expect(on.status).toBe(200);
  client = new Client({ name: 'onebrain-test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
});

afterAll(async () => {
  await client?.close();
  await stack?.stop();
});

describe('MCP tool hints', () => {
  it('gives every tool its three hints as booleans and openWorldHint false, with the values of the table, and fails for a tool with no row', async () => {
    const { tools } = await client.listTools();
    // A new tool has no row, and a removed one leaves its row behind: either fails here.
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(TABLE).sort());
    for (const tool of tools) {
      const hints = (tool.annotations ?? {}) as Record<string, unknown>;
      for (const hint of THREE) {
        expect(typeof hints[hint], `${tool.name}.${hint}`).toBe('boolean');
      }
      // The names check above guarantees the row.
      const [readOnlyHint, destructiveHint, idempotentHint] = TABLE[tool.name] as [
        boolean,
        boolean,
        boolean,
      ];
      expect(hints, tool.name).toEqual({
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint: false,
      });
    }
  });

  it('keeps one memory when remember is called twice with the same text, as idempotentHint says', async () => {
    const remember = async () => {
      const result = (await client.callTool({
        name: 'remember',
        arguments: { text: 'Acme renews in April' },
      })) as ToolResult;
      expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
      return payload(result).data[0].id as string;
    };
    const first = await remember();
    expect(await remember()).toBe(first);
    const [row] = await stack.adminSql<{ n: number }[]>`
      select count(*)::int as n from memories m
      join workspaces w on w.id = m.workspace_id
      where w.slug = 'kenso'`;
    expect(row?.n).toBe(1);
  });
});
