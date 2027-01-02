// AMEM-161: a key with nothing but the scopes over the coding agents reads no memory, no file and
// nothing else of the workspace. Every read route of the API's own document is asked, so a route that
// comes later is in here from its first day; then the MCP tools and resources.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

const SECRET = 'Zanzibar'; // stands in the file, the memory and the folder's name
type Param = { name: string; in: string; required?: boolean; schema?: { format?: string } };
type Operation = { operationId: string; parameters?: Param[] };
const DOCUMENT = JSON.parse(
  readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
) as { paths: Record<string, Record<string, Operation>> };

let stack: Stack;
let owner: Rest;
let steering: Rest; // agents:read, agents:control and agents:admin, and no other scope
let key: string;
let memory: string;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  owner = rest(stack, await stack.token('owner@test'));
  const file = { path: `${SECRET}/notes.md`, body: `${SECRET} renews in March.`, baseVersion: 0 };
  expect((await owner.put('files', file)).status).toBeLessThan(300);
  const saved = await owner.post('memories', { text: `${SECRET} pays by card.`, folder: SECRET });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  memory = saved.body.id;
  const agent = await owner.post('agents', { name: 'steer', owner: 'owner@test' });
  const made = await owner.post(`agents/${agent.body.id}/keys`, {
    scopes: ['agents:read', 'agents:control', 'agents:admin'],
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  key = made.body.key;
  steering = rest(stack, key);
}, 120_000);
afterAll(() => stack?.stop());

it('gets nothing from any read route of the workspace', async () => {
  const values: Record<string, string> = {
    workspace: 'kenso',
    path: `${SECRET}/notes.md`,
    name: 'steer',
    session: 'steer-bot',
    pool: 'help-bot',
  };
  const fill = ({ name, schema }: Param) =>
    encodeURIComponent(schema?.format === 'uuid' ? memory : (values[name] ?? '1'));
  const answers = new Map<string, [status: number, code: string | undefined]>();
  for (const [path, methods] of Object.entries(DOCUMENT.paths)) {
    const read = methods.get;
    if (!read || !path.startsWith('/v1/workspaces/{workspace}')) continue;
    const params = read.parameters ?? [];
    const inPath = params
      .filter((one) => one.in === 'path')
      .reduce((to, one) => to.replace(`{${one.name}}`, fill(one)), path);
    const query = params
      .filter((one) => one.in === 'query' && (one.required || one.name === 'path'))
      .map((one) => `${one.name}=${fill(one)}`)
      .join('&');
    const reply = await steering.get(`${inPath}${query && `?${query}`}`);
    answers.set(read.operationId, [reply.status, reply.body?.error?.code]);
    // Its own path in a refusal is what the caller sent, so the text of what is there is looked for.
    expect(JSON.stringify(reply.body), read.operationId).not.toMatch(/renews|pays by card/);
  }
  expect(answers.size).toBeGreaterThan(40);
  // Refused, each of them: a 400 would say only that this test asked wrong. `forbidden` is a route
  // for people or admins, which says so before it looks at a scope.
  const others = [...answers].filter(
    ([, [status, code]]) =>
      status !== 403 || !['insufficient_scope', 'forbidden'].includes(code ?? ''),
  );
  // But for the one read route these scopes open, and this workspace has no coding agents.
  expect(others).toEqual([['codingAgentsStream', [404, 'not_found']]]);
  for (const route of ['getFile', 'listTree', 'listMemories', 'getMemory', 'listSources']) {
    expect([route, answers.get(route)]).toEqual([route, [403, 'insufficient_scope']]);
  }
  // The same requests are good ones: the owner gets their answers.
  for (const path of [`files?path=${SECRET}/notes.md`, 'tree', 'memories', `memories/${memory}`]) {
    expect([path, (await owner.get(path)).status]).toEqual([path, 200]);
  }
});

it('searches, saves and changes nothing, and is told no more than that it may not', async () => {
  const path = `${SECRET}/notes.md`;
  const calls = {
    search: steering.post('search', { query: SECRET }),
    save: steering.post('memories', { text: 'It moved to April.' }),
    forget: steering.post(`memories/${memory}/forget`, { reason: 'wrong' }),
    write: steering.put('files', { path, body: 'x', baseVersion: 1 }),
    delete: steering.del(`nodes?path=${path}`),
    me: steering.get('/v1/me'),
  };
  for (const [name, call] of Object.entries(calls)) {
    const { status, body } = await call;
    expect([name, status, body.error?.code]).toEqual([name, 403, 'insufficient_scope']);
  }
});

it('gets nothing through MCP', async () => {
  const ask = async (method: string, params: object) => {
    const response = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return response.text();
  };
  const tools: Record<string, object> = {
    search: { query: SECRET },
    read: { path: `${SECRET}/notes.md` },
    list: {},
    folder_map: {},
    remember: { text: 'It moved to April.' },
    forget: { id: memory, reason: 'wrong' },
  };
  for (const [name, args] of Object.entries(tools)) {
    const said = await ask('tools/call', { name, arguments: args });
    expect(said, name).toContain('insufficient_scope');
    expect(said, name).not.toMatch(/renews|pays by card/);
  }
  const brief = await ask('resources/read', { uri: 'onebrain://brief' });
  expect(brief).toContain('error');
  expect(brief).not.toMatch(/renews|pays by card/);
});
