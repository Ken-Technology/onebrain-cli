import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, startStack } from '../acceptance/helpers.ts';

// MCP remember and write reach the same domain functions as REST; this proves the key is masked
// in what they store and in what every tool answers.
let stack: Stack;
let key = ''; // minted through POST agents/{id}/keys (createKey): never a literal in this file
let client: Client | undefined;

/** One tool call: whether it failed, its text, and that text parsed. */
async function call(name: string, args: Record<string, unknown>) {
  const result = await (client as Client).callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  const text = first?.text ?? '';
  return { isError: result.isError === true, text, body: JSON.parse(text) as Json };
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const admin = await stack.token('admin@test');
  const agent = await rest(stack, admin).post('agents', {
    name: 'admin-claude',
    owner: 'admin@test',
  });
  if (agent.status !== 201) throw new Error(`agent: ${agent.status} ${JSON.stringify(agent.body)}`);
  const minted = await rest(stack, admin).post(`agents/${agent.body.id}/keys`, {});
  if (minted.status !== 201) throw new Error(`key: ${minted.status}`);
  key = minted.body.key;
  client = new Client({ name: 'own-keys', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
});

afterAll(async () => {
  await client?.close();
  await stack?.stop();
});

describe('MCP remember and write with a One Brain key in the text', () => {
  // The answer shows the text because what was stored is not what was sent (DEV-35567).
  it('remember stores and answers the text with the key masked', async () => {
    const saved = await call('remember', { text: `my key is ${key} ok` });
    expect(saved.isError).toBe(false);
    expect(saved.body.data[0].text).toBe('my key is [redacted:secret] ok');
    const read = await call('read', { id: saved.body.data[0].id });
    expect(read.body.data[0].text).toBe('my key is [redacted:secret] ok');
    for (const reply of [saved, read]) expect(reply.text).not.toContain(key);
  });

  it('write stores a file body with the key masked', async () => {
    // Under me/ an agent key's write is applied at once; me/ is admin@test's, the agent's owner.
    const written = await call('write', { path: 'me/keys.md', body: `deploy with ${key}` });
    expect(written.isError).toBe(false);
    expect(written.body.data[0]).toMatchObject({ kind: 'file', path: 'me/keys.md', version: 1 });
    const read = await call('read', { path: 'me/keys.md' });
    expect(read.body.data[0].body).toBe('deploy with [redacted:secret]');
    for (const reply of [written, read]) expect(reply.text).not.toContain(key);
  });
});
