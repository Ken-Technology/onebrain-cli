// S-tier D3 (task 11): an agent's write that would cut most of a file is refused with 409
// large_deletion, in a direct folder, a review folder, with propose and through MCP, and so is an
// agent's restore that would. Nothing is held: no improvement is created. An edit that keeps 20%
// or more is applied. In process on a dev machine, against the built image in CI.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Rest, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const q = encodeURIComponent;
/** `n` bytes of plain words: one byte a character, and nothing the redactor masks. */
const text = (n: number) => 'The handbook says so. '.repeat(Math.ceil(n / 22)).slice(0, n);
const refusal = (path: string) => ({ code: 'large_deletion', path, keptPercent: 5 });

describe('S-tier D3: a large deletion is refused, never held', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let key = '';
  const as = (token: string): Rest => rest(stack, token);
  const proposalsOn = async (path: string) => {
    const [row] = await stack.adminSql`
      select count(*)::int as n from improvements i join nodes n on n.id = i.node_id
       where n.path = ${path}`;
    return row?.n as number;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    for (const [path, writePolicy] of [
      ['open', 'direct'],
      ['strict', 'review'],
    ] as const) {
      const folder = await as(admin).post('folders', { path, writePolicy });
      if (folder.status !== 201) throw new Error(JSON.stringify(folder.body));
    }
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(JSON.stringify(agent.body));
    const made = await as(a).post(`agents/${agent.body.id}/keys`, {});
    if (made.status !== 201) throw new Error(`key: ${made.status}`);
    key = made.body.key as string; // minted at run time; never in a failure message
    for (const path of ['open/one.md', 'open/two.md', 'open/three.md', 'strict/one.md']) {
      const put = await as(a).put('files', { path, body: text(2000), baseVersion: 0 });
      if (put.status !== 200) throw new Error(JSON.stringify(put.body));
    }
  }, 120_000);
  afterAll(() => stack?.stop());

  it('refuses an agent write that keeps 5% of a file in a direct folder, and writes nothing', async () => {
    const cut = await as(key).put('files', {
      path: 'open/one.md',
      body: text(100),
      baseVersion: 1,
    });
    expect(cut.status).toBe(409);
    expect(cut.body.error).toMatchObject(refusal('open/one.md'));
    const still = await as(a).get(`files?path=${q('open/one.md')}`);
    expect(still.body.version).toBe(1);
    expect(await proposalsOn('open/one.md')).toBe(0);
  });

  it('refuses it in a review folder and when the agent asks for review, and proposes nothing', async () => {
    const strict = await as(key).put('files', {
      path: 'strict/one.md',
      body: text(100),
      baseVersion: 1,
    });
    expect(strict.status).toBe(409);
    expect(strict.body.error).toMatchObject(refusal('strict/one.md'));
    const asked = await as(key).put('files', {
      path: 'open/two.md',
      body: text(100),
      baseVersion: 1,
      propose: true,
    });
    expect(asked.status).toBe(409);
    expect(asked.body.error).toMatchObject(refusal('open/two.md'));
    expect(await proposalsOn('strict/one.md')).toBe(0);
    expect(await proposalsOn('open/two.md')).toBe(0);
  });

  it('refuses it through MCP as an error result with the same body', async () => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    let result: { isError?: unknown; content?: unknown };
    try {
      result = (await client.callTool({
        name: 'write',
        arguments: { path: 'open/three.md', body: text(100), baseVersion: 1 },
      })) as { isError?: unknown; content?: unknown };
    } finally {
      await client.close();
    }
    expect(result.isError).toBe(true);
    const [answer] = result.content as { type: string; text: string }[];
    expect(JSON.parse(answer?.text ?? '{}').error).toMatchObject(refusal('open/three.md'));
    expect((await as(a).get(`files?path=${q('open/three.md')}`)).body.version).toBe(1);
  });

  it("refuses an agent's restore that would keep 5% of the file, and a person restores it", async () => {
    const short = await as(a).put('files', {
      path: 'open/restore.md',
      body: text(100),
      baseVersion: 0,
    });
    expect(short.status).toBe(200);
    expect(
      (await as(a).put('files', { path: 'open/restore.md', body: text(2000), baseVersion: 1 }))
        .status,
    ).toBe(200);
    const refused = await as(key).post('files/restore', { path: 'open/restore.md', version: 1 });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject(refusal('open/restore.md'));
    const byPerson = await as(a).post('files/restore', { path: 'open/restore.md', version: 1 });
    expect(byPerson.status).toBe(200);
    expect(byPerson.body.version).toBe(3);
  });

  it('applies an agent edit that keeps 20% of the file', async () => {
    const edit = await as(key).put('files', {
      path: 'open/one.md',
      body: text(400),
      baseVersion: 1,
    });
    expect(edit.status).toBe(200);
    expect(edit.body.version).toBe(2);
  });
});
