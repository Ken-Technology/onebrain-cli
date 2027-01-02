import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AGENT_OPERATIONS, type Ctx } from '@onebrain/domain';
import { expect, it } from 'vitest';
import type { McpAccess } from '../../src/mcp/caller.ts';
import { registerTools } from '../../src/mcp/tools.ts';

type Handler = (input: object) => Promise<{ content: { text: string }[] }>;

/** What one request registers, for a caller that is refused with `reason`. */
const registered = (reason: string) => {
  const tools = new Map<string, { description: unknown; handler: Handler }>();
  const server = {
    registerTool: (name: string, description: unknown, handler: Handler) =>
      tools.set(name, { description, handler }),
  } as unknown as McpServer;
  const ctx = { env: { LINK_ALLOWLIST: [], PUBLIC_URL: 'https://brain.test' } } as unknown as Ctx;
  registerTools(server, ctx, { caller: null, reason } as unknown as McpAccess);
  return tools;
};

it('two requests share what describes a tool, and nothing that knows its caller', async () => {
  const [one, two] = [registered('one was refused'), registered('two was refused')];
  expect([...one.keys()]).toEqual([...two.keys()]);
  // Its own nine, and those over the coding agents, which this caller does not see: one word for all.
  expect(one.size).toBe(9 + AGENT_OPERATIONS.length);
  expect(new Set([...one.values()].map(({ description }) => description)).size).toBe(9 + 1);
  for (const [name, { description, handler }] of one) {
    expect(two.get(name)?.description, name).toBe(description);
    expect(two.get(name)?.handler, name).not.toBe(handler);
  }
  const said = async (tools: typeof one) =>
    (await tools.get('list')?.handler({}))?.content[0]?.text;
  expect(await said(one)).toContain('one was refused');
  expect(await said(two)).toContain('two was refused');
});
