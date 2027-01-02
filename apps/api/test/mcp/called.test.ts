import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { log } from '@onebrain/core';
import { afterEach, expect, it, vi } from 'vitest';
import { testCaller } from '../../../../packages/domain/test/helpers.ts';
import type { McpAccess } from '../../src/mcp/caller.ts';
import { createMcpServer } from '../../src/mcp/server.ts';
import { mcpRouter } from '../../src/mcp.ts';
import { testCtx } from '../helpers.ts';

// The server of a request that calls a tool has that tool alone (server.ts). Its answer is the one of
// a server with all of them, whether the input is right or wrong, and for a name that no tool has.
const access = { caller: null, reason: 'No workspace' } as unknown as McpAccess;

/** What a client gets from a server made for a call of `called`, or from one with every tool. */
async function ask<T>(called: string | undefined, question: (client: Client) => Promise<T>) {
  const server = createMcpServer(testCtx(), access, undefined, called);
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await server.connect(ours);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(theirs);
  try {
    return await question(client);
  } finally {
    await client.close();
  }
}

/** What a client is told that calls `name`, by a server that knew of it or did not. */
const answer = (name: string, input: Record<string, unknown>, called?: string) =>
  ask(called, (client) =>
    client.callTool({ name, arguments: input }).catch((error: Error) => ({ threw: error.message })),
  );

const INPUTS = {
  search: { query: 'a' },
  read: { path: 'a.md' },
  list: {},
  remember: { text: 'a' },
  forget: { id: 'a', reason: 'b' },
  write: { path: 'a.md', content: 'b' },
  move_memories: { ids: ['a'], to: 'b' },
  folder_map: {},
  message: { to: 'a', text: 'b' },
  'no such tool': {},
};

it.each(Object.entries(INPUTS))('%s answers as with every tool there', async (name, input) => {
  for (const given of [input, { nothing: 'it knows', id: 5, path: 5, query: 5 }]) {
    const alone = await answer(name, given, name);
    expect(alone).toEqual(await answer(name, given));
    expect(JSON.stringify(alone)).toMatch(/No workspace|nvalid|not found/);
  }
});

const TOOLS = Object.keys(INPUTS).filter((name) => name !== 'no such tool');
const listed = (called?: string) =>
  ask(called, async (client) => (await client.listTools()).tools.map((tool) => tool.name));

// The server of a call holds that tool and no other. Any other name is to it what a name that no
// tool has is to a server with all of them. Through /mcp only the call it was made for reaches it.
it.each(TOOLS)('the server of a call of %s holds that tool alone', async (called) => {
  expect(await listed(called)).toEqual((await listed()).filter((name) => name === called));
  const unknown = JSON.stringify(await answer('no such tool', {}));
  expect(unknown).toMatch(/Tool no such tool not found/);
  for (const other of TOOLS.filter((name) => name !== called)) {
    const told = await answer(other, INPUTS[other as keyof typeof INPUTS], called);
    expect([other, told]).toEqual([other, JSON.parse(unknown.replaceAll('no such tool', other))]);
  }
});

afterEach(() => vi.restoreAllMocks());

/** What /mcp answers this body: its messages, in the order they were asked. */
async function sent(body: unknown) {
  const caller = testCaller({ via: 'mcp', agentMessages: false });
  const router = mcpRouter({ ctx: testCtx(), authenticate: async () => caller });
  const response = await router.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, said: JSON.stringify(await response.json()) };
}
const call = (name: unknown, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: { nothing: 'it knows', id: 5, path: 5, query: 5 } },
});

// Which server a request gets is read from its body (mcp.ts): only one that is a single call gets
// the server of that tool. What each is told is what the server with every tool told it before.
it('/mcp tells every tool known and any other name unknown, as with all tools there', async () => {
  // folder_map and message take this input, so they run, and the database that is not here is
  // busy, not an unknown error. The others refuse the input. None is unknown. Its line is not wanted.
  vi.spyOn(log, 'error').mockImplementation(() => {});
  for (const name of TOOLS) {
    const { status, said } = await sent(call(name));
    const told = ['folder_map', 'message'].includes(name)
      ? /The database cannot be reached/
      : /nvalid/;
    expect([name, status, said]).toEqual([name, 200, expect.stringMatching(told)]);
    expect(said).not.toMatch(/not found/);
  }
  for (const name of ['no such tool', 'Search', ' search', 'search ', '']) {
    const { status, said } = await sent(call(name));
    expect([name, status, said]).toEqual([
      name,
      200,
      expect.stringContaining(`Tool ${name} not found`),
    ]);
  }
  // No call of one tool by its name: the server has every tool, as these answers need.
  const two = await sent([call('search', 1), call('read', 2), call('no such tool', 3)]);
  expect(two.status).toBe(200);
  const [search, read, none] = JSON.parse(two.said) as unknown[];
  expect(JSON.stringify([search, read])).not.toMatch(/not found/);
  expect(JSON.stringify(none)).toMatch(/Tool no such tool not found/);
  const list = await sent({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = (JSON.parse(list.said) as { result: { tools: { name: string }[] } }).result.tools;
  // Messages are off for this caller, and write is never shown: both are still known when called.
  const shown = TOOLS.filter((name) => name !== 'write' && name !== 'message');
  expect(names.map((tool) => tool.name)).toEqual(shown);
  for (const name of [5, null, ['search'], { name: 'search' }, undefined]) {
    const { status, said } = await sent(call(name));
    // The SDK's own refusal of a call that names no tool, from the server with every tool.
    expect([name, status, said]).toEqual([name, 200, expect.stringMatching(/"code":-32603/)]);
    expect(said).toMatch(/expected string, received/);
  }
});

// The server is closed behind the answer, where nothing waits for it (mcp.ts). Were a close ever to
// fail, nobody would hold that promise, and Node ends a process for a rejection that nobody holds.
it('logs a server that does not close, and leaves the process no rejection', async () => {
  // First the servers of the requests before this one, which close behind their answers too.
  const turns = async () => {
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await turns();
  const unheld: unknown[] = [];
  const note = (reason: unknown) => unheld.push(reason);
  process.on('unhandledRejection', note);
  const lines: unknown[][] = [];
  vi.spyOn(log, 'error').mockImplementation((...line) => void lines.push(line));
  // By hand: a mock of vitest holds the promise it answers, and so hides that nobody else does.
  const { close } = McpServer.prototype;
  McpServer.prototype.close = () => Promise.reject(new TypeError('secret in a message'));
  try {
    const { status, said } = await sent({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect([status, said]).toEqual([200, '{"result":{},"jsonrpc":"2.0","id":1}']);
    // Node tells of a rejection nobody holds once the turn that made it is over.
    await turns();
    expect(unheld).toEqual([]);
    expect(lines).toEqual([
      [
        'The MCP server of a request did not close',
        { requestId: expect.any(String), name: 'TypeError' },
      ],
    ]);
  } finally {
    McpServer.prototype.close = close;
    process.off('unhandledRejection', note);
  }
});
