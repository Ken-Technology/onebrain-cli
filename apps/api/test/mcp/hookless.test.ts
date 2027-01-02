// DEV-33769: clients that have no hooks, such as claude.ai. /mcp gives such a session an id, its
// first message registers it, and what waits for it comes at the end of the answer of its next One
// Brain call. Any other client pays nothing for that.
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type Caller, closeDb, createDb, type Db } from '@onebrain/db';
import { type Ctx, NOTE_MEANS } from '@onebrain/domain';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordingDb } from '../../../../packages/domain/test/loop/helpers.ts';
import { wire } from '../../../../packages/domain/test/wire.ts';
import { mcpRouter } from '../../src/mcp.ts';
import { type Json, type Rest, rest, type Stack, startStack } from '../acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let key: string; // the agent of the client with no hooks
let otherKey: string; // another agent of the same person
let mate: Rest; // the same, as a client with hooks
let boss: string; // its address

const post = (method: string, params: Json, session?: string, bearer = key) =>
  fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
const hello = (name: string, bearer = key) =>
  post(
    'initialize',
    { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '0' } },
    undefined,
    bearer,
  );
/** The id /mcp gives a new session of a client with no hooks. */
const connect = async (bearer = key): Promise<string> => {
  const given = (await hello('claude-ai', bearer)).headers.get('Mcp-Session-Id');
  expect(given).toMatch(/^ob-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  return given as string;
};
type Said = { isError: boolean; texts: string[] };
/** What the agent reads of a tool's answer: each text of it. */
const call = async (name: string, args: Json, session?: string, bearer = key): Promise<Said> => {
  const response = await post('tools/call', { name, arguments: args }, session, bearer);
  expect(response.status).toBe(200);
  expect(response.headers.get('Mcp-Session-Id')).toBeNull();
  const { result } = (await response.json()) as Json;
  return {
    isError: result.isError === true,
    texts: result.content.map((item: Json) => {
      expect(item.type).toBe('text');
      return item.text;
    }),
  };
};
const search = (session?: string, bearer = key) =>
  call('search', { query: 'invoices' }, session, bearer);
const rows = (session: string) =>
  stack.adminSql`select * from agent_sessions where client_session = ${session}`;
/** A session of such a client that sent its first message, and its address. */
const started = async (): Promise<{ session: string; address: string }> => {
  const session = await connect();
  await call('message', { to: boss, text: 'Hello' }, session);
  const [row] = await rows(session);
  return { session, address: row?.address };
};
/** A message to it, from the agent of the other client. */
const write = async (to: string, text: string, more: Json = {}): Promise<Json> => {
  const reply = await mate.post('agent-messages', { from: boss, to, text, ...more });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0];
};
const block = (text: string) =>
  `<onebrain-message from="${boss} (another agent of yours)"${NOTE_MEANS}>${text}</onebrain-message>`;
const waiting = async (): Promise<Json[]> =>
  (await mate.get(`agent-messages/waiting?session=${boss}`)).body.data;
const quiet = (session: string, time: string) => stack.adminSql`
  update agent_sessions set seen_at = now() - ${time}::interval where client_session = ${session}`;
const turn = async (agentMessages: boolean) => {
  const reply = await admin.patch('/v1/workspaces/kenso', { agentMessages });
  expect(reply.body.agentMessages).toBe(agentMessages);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  const keyOf = async (name: string) => {
    const made = await admin.post('agents', { name, owner: 'admin@test' });
    return (await admin.post(`agents/${made.body.id}/keys`, {})).body.key as string;
  };
  key = await keyOf('claude-ai');
  otherKey = await keyOf('claude-code');
  mate = rest(stack, otherKey);
  await turn(true);
  const reply = await mate.put('agent-sessions', {
    harness: 'claude-code',
    session: 'boss',
    state: 'working',
  });
  boss = reply.body.address;
}, 300_000);
afterAll(() => stack?.stop());

describe('the session id', () => {
  it('comes with the answer to initialize, for a client with no hooks and with messages on', async () => {
    const first = await connect();
    expect(await connect()).not.toBe(first);
    for (const name of [
      'claude-code',
      'Claude-Code',
      'codex-mcp-client',
      'cursor-vscode',
      'gemini-cli-mcp-client',
    ]) {
      expect((await hello(name)).headers.get('Mcp-Session-Id'), name).toBeNull();
    }
    for (const method of ['tools/list', 'ping']) {
      for (const session of [undefined, first]) {
        const reply = await post(method, {}, session);
        expect(reply.status).toBe(200);
        expect(reply.headers.get('Mcp-Session-Id')).toBeNull();
      }
    }
    await turn(false);
    try {
      const reply = await hello('claude-ai');
      expect([reply.status, reply.headers.get('Mcp-Session-Id')]).toEqual([200, null]);
    } finally {
      await turn(true);
    }
  });
});

describe('the first message', () => {
  it('registers the session, and only then comes with the introduction', async () => {
    const session = await connect();
    const first = await call('message', { to: boss, text: 'One' }, session);
    const [row, ...others] = await rows(session);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ harness: 'other', state: 'working', client_agent: '' });
    expect(first).toEqual({
      isError: false,
      texts: [
        `{"sent":"${boss}"}`,
        expect.stringContaining(`One Brain messages: your user connected their agents`),
      ],
    });
    expect(first.texts[1]).toContain(`You are ${row?.address}. `);
    expect(await call('message', { to: boss, text: 'Two' }, session)).toEqual({
      isError: false,
      texts: [`{"sent":"${boss}"}`],
    });
    expect(await rows(session)).toHaveLength(1);
    expect((await waiting()).at(-1)?.show).toBe(
      `<onebrain-message from="${row?.address} (another agent of yours)"${NOTE_MEANS}>Two</onebrain-message>`,
    );
  });

  it('has the introduction also when it cannot be sent: the next one has none', async () => {
    const session = await connect();
    const first = await call('message', { to: 'zzzz', text: 'Hi' }, session);
    expect(first.isError).toBe(true);
    expect(first.texts).toEqual([
      '{"error":{"code":"not_found","message":"No such agent"}}',
      expect.stringContaining('One Brain messages: '),
    ]);
    expect((await call('message', { to: boss, text: 'Hi' }, session)).texts).toHaveLength(1);
  });

  it('a find, and a call that is wrong, register nobody', async () => {
    const session = await connect();
    expect((await call('message', { find: '' }, session)).texts).toHaveLength(1);
    const wrong = await call('message', { to: boss }, session);
    expect(wrong.texts).toEqual(['{"error":{"code":"invalid_request","message":"Pass text"}}']);
    await search(session);
    expect(await rows(session)).toHaveLength(0);
  });

  it('without an id of ours it is told to connect, as before', async () => {
    const text =
      '{"error":{"code":"invalid_request","message":"This client is not connected for messages. Run onebrain connect"}}';
    for (const session of [undefined, 'abc', `ob-${randomUUID()}x`, randomUUID()]) {
      expect(await call('message', { to: boss, text: 'Hi' }, session)).toEqual({
        isError: true,
        texts: [text],
      });
    }
  });

  it('two at once make one row', async () => {
    const session = await connect();
    const both = await Promise.all(
      ['a', 'b'].map((text) => call('message', { to: boss, text }, session)),
    );
    expect(both.map(({ isError }) => isError)).toEqual([false, false]);
    expect(await rows(session)).toHaveLength(1);
  });

  it('finds others from its own place, and never itself', async () => {
    const { session, address } = await started();
    const { texts } = await call('message', { find: '' }, session);
    const { agents } = JSON.parse(texts[0] as string) as { agents: string[] };
    // Without a word a line is the address, and the task of an agent that has one.
    const named = agents.map((line) => line.split(' ')[0]);
    expect(named).toContain(boss);
    expect(named).not.toContain(address);
  });
});

describe('secrets in a text', () => {
  // Built at run time: never a key-shaped literal in a file.
  const secret = ['AKIA', 'Q3EGWZ7TBSMXK4PD'].join('');
  const stored = async () => {
    const [last] = await stack.adminSql`
      select * from agent_messages order by created_at desc, id limit 1`;
    return stack.decrypt(last?.workspace_id, 'agent_messages.text_enc', last?.id, last?.text_enc);
  };

  it('are masked before it is stored, and the agent is told', async () => {
    const { session } = await started();
    const one = await call('message', { to: boss, text: `Use ${secret} there` }, session);
    expect(one.texts).toEqual([
      `{"sent":"${boss}"}`,
      '1 secret in your text was masked before it was sent.',
    ]);
    expect(await stored()).toMatch(/^Use \[redacted:[\w-]+\] there$/);
    // Nothing was sent, so nothing says that it was.
    const none = await call('message', { to: 'zzzz', text: `Use ${secret} there` }, session);
    expect(none.texts).toEqual(['{"error":{"code":"not_found","message":"No such agent"}}']);
  });

  it('are all that is masked: addresses, phone numbers and git remotes arrive as written', async () => {
    const { session, address } = await started();
    for (const text of [
      'Is the inbox dana@acme.com paused?',
      'Clone git@github.com:acme/shop.git',
      'Call +44 20 7946 0958',
    ]) {
      await write(address, text);
      expect((await search(session)).texts.slice(1)).toEqual([block(text)]);
      const { texts } = await call('message', { to: boss, text }, session);
      expect(texts).toEqual([`{"sent":"${boss}"}`]);
      expect(await stored()).toBe(text);
    }
    // Only the secrets count.
    const mixed = `Mail dana@acme.com the key ${secret}, then the key ${secret.replace('Q3', 'R4')}`;
    expect((await call('message', { to: boss, text: mixed }, session)).texts).toEqual([
      `{"sent":"${boss}"}`,
      '2 secrets in your text were masked before it was sent.',
    ]);
    expect(await stored()).toBe(
      'Mail dana@acme.com the key [redacted:secret], then the key [redacted:secret]',
    );
  });

  it('are masked in a text sent straight to the API too', async () => {
    const { address } = await started();
    const { id } = await write(address, `Use ${secret} there`);
    const once = await stored();
    expect(once).toMatch(/^Use \[redacted:[\w-]+\] there$/);
    // The words it is found by are readable text: they are those of the masked one.
    const [words] = await stack.adminSql`
      select stems::text as stems from agent_message_words where id = ${id}`;
    expect(words?.stems).toContain("'redact");
    expect(words?.stems).not.toContain(secret.toLowerCase());
    // What is masked stays as it is.
    await write(address, once);
    expect(await stored()).toBe(once);
  });
});

describe('what waits for it', () => {
  it("reaches a client of the protocol's own SDK, which sends the id back by itself", async () => {
    const client = new Client({ name: 'claude-ai', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport as Parameters<Client['connect']>[0]);
    try {
      const said = async (name: string, args: Json) =>
        ((await client.callTool({ name, arguments: args })).content as { text: string }[]).map(
          ({ text }) => text,
        );
      const { tools } = await client.listTools();
      expect(tools.at(-1)?.name).toBe('message');
      const [, intro] = await said('message', { to: boss, text: 'Hello from the SDK' });
      const address = /You are (\w+)\. /.exec(intro ?? '')?.[1] as string;
      await write(address, 'Hello back');
      expect((await said('search', { query: 'invoices' })).slice(1)).toEqual([block('Hello back')]);
    } finally {
      await client.close();
    }
  });

  it('comes at the end of the next call of any tool, word for word, once', async () => {
    const { session, address } = await started();
    const before = await search(session);
    expect(before.texts).toHaveLength(1);
    const text = 'See ![a](https://example.com/a.png) and https://example.com/b\nthen "stop".';
    await write(address, text);
    const next = await search(session);
    expect(next.isError).toBe(false);
    expect(next.texts).toEqual([expect.any(String), block(text)]);
    expect(JSON.parse(next.texts[0] as string)).toHaveProperty('data');
    expect((await search(session)).texts).toHaveLength(1);
    const [kept] = await stack.adminSql`
      select m.state, m.delivered_at from agent_messages m join agent_sessions s on s.id = m.to_id
       where s.address = ${address}`;
    expect(kept).toEqual({ state: 'delivered', delivered_at: expect.any(String) });
  });

  it('comes after a tool that failed too', async () => {
    const { session, address } = await started();
    await write(address, 'Stop');
    const failed = await call('read', { path: 'no/such/file.md' }, session);
    expect(failed.isError).toBe(true);
    expect(failed.texts).toEqual([expect.stringContaining('"not_found"'), block('Stop')]);
  });

  it('is the answer to its question, also after half an hour, and not after a day', async () => {
    const { session, address } = await started();
    const ask = async () => {
      const { texts } = await call(
        'message',
        { to: boss, text: 'Port?', needs_reply: true },
        session,
      );
      const said = JSON.parse(texts[0] as string);
      expect(said).toEqual({
        asked: boss,
        id: expect.stringMatching(/^\w{4}$/),
        note: 'The answer comes with your next One Brain call',
      });
      return said.id as string;
    };
    const id = await ask();
    await quiet(session, '30 minutes');
    const answered = await mate.post('agent-messages', { from: boss, replyTo: id, text: '9090' });
    expect(answered.status).toBe(201);
    expect((await search(session)).texts[1]).toBe(
      `<onebrain-message from="${boss} (another agent of yours)" answer="${id}">9090</onebrain-message>`,
    );
    // That call says that it is there.
    const [row] = await stack.adminSql`
      select seen_at > now() - interval '1 minute' as seen from agent_sessions
       where client_session = ${session}`;
    expect(row?.seen).toBe(true);

    const second = await ask();
    await quiet(session, '25 hours');
    const late = await mate.post('agent-messages', { from: boss, replyTo: second, text: '9090' });
    // AMEM-171: it settles the question all the same, and says that nobody is there to read it.
    expect([late.status, late.body.data?.[0]?.note]).toEqual([
      201,
      `${address} has ended. Your answer settled its question and reaches it only if it is resumed. Nobody waits for it: go on`,
    ]);
  });

  // DEV-33777: the same as for a client with hooks (message.test.ts).
  it('answers with to as well when to names who asked, and is told whom it is from otherwise', async () => {
    const { session } = await started();
    const { address: other } = await started();
    const { ref } = await write((await rows(session))[0]?.address, 'Port?', { needsReply: true });
    const answer = async (to: string) =>
      JSON.parse(
        (await call('message', { reply_to: ref, to, text: '9090' }, session)).texts[0] as string,
      );
    expect(await answer(other)).toEqual({
      error: {
        code: 'invalid_request',
        message: `Question ${ref} is from ${boss}: answer it without to, and write to anyone else in a message of its own`,
      },
    });
    expect(await answer(boss)).toEqual({ sent: boss });
    const answers = (await waiting()).filter(({ show }) => show.includes(`answer="${ref}"`));
    expect(answers).toMatchObject([{ kind: 'answer', to: boss }]);
  });

  it('is not found once it was quiet for 12 minutes', async () => {
    const { session, address } = await started();
    const found = async () =>
      (await mate.get(`agent-sessions?find=${address}`)).body.data.map((one: Json) => one.address);
    expect(await found()).toEqual([address]);
    await quiet(session, '12 minutes');
    expect(await found()).toEqual([]);
  });

  it('comes with one of two calls at once', async () => {
    const { session, address } = await started();
    await write(address, 'Once');
    const both = await Promise.all([search(session), search(session)]);
    expect(both.flatMap(({ texts }) => texts.slice(1))).toEqual([block('Once')]);
  });

  it('comes in parts of 10,000 characters, the oldest first', async () => {
    const { session, address } = await started();
    const long = ['a', 'b', 'c'].map((letter) => letter.repeat(6_000));
    for (const text of long) await write(address, text);
    for (const text of long) expect((await search(session)).texts.slice(1)).toEqual([block(text)]);
    expect((await search(session)).texts).toHaveLength(1);
    for (const text of ['one', 'two', 'three']) await write(address, text);
    expect((await search(session)).texts.slice(1)).toEqual([
      ['one', 'two', 'three'].map(block).join('\n'),
    ]);
  });

  it('never comes to another key that sends the same id', async () => {
    const { session, address } = await started();
    await write(address, 'Mine');
    expect((await search(session, otherKey)).texts).toHaveLength(1);
    expect((await search(session)).texts.slice(1)).toEqual([block('Mine')]);
  });

  it('waits while messages are off', async () => {
    const { session, address } = await started();
    await write(address, 'Later');
    await turn(false);
    try {
      expect((await search(session)).texts).toHaveLength(1);
    } finally {
      await turn(true);
    }
    expect((await search(session)).texts.slice(1)).toEqual([block('Later')]);
  });
});

// The router on the stack's own database, with a handle that is watched or broken.
describe.skipIf(process.env.ONEBRAIN_ACCEPTANCE_API_URL)('what it costs', () => {
  let caller: Caller;
  /** A search through /mcp on `db`, as the bytes of its answer. */
  const searchOn = async (db: Db, session?: string): Promise<Json> => {
    const ctx = { ...(stack.ctx as Ctx), db };
    const response = await mcpRouter({ ctx, authenticate: async () => caller }).request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer any',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'invoices' } },
      }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as Json).result;
  };

  beforeAll(async () => {
    const [row] = await stack.adminSql`
      select s.workspace_id, s.principal_id, s.person_id from agent_sessions s
       where s.harness = 'other' limit 1`;
    caller = {
      principalId: row?.principal_id,
      kind: 'agent',
      displayName: 'claude-ai',
      email: null,
      workspaceId: row?.workspace_id,
      workspaceSlug: 'kenso',
      role: 'admin',
      ownerPrincipalId: row?.person_id,
      actsAs: row?.person_id,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'mcp',
      requestId: 'hookless-test',
    };
  });

  it('nothing for a client with hooks, and one statement for a session nothing waits for', async () => {
    const { session } = await started();
    const { db } = stack.ctx as Ctx;
    const sent = async (id?: string) => {
      const recorded = recordingDb(db);
      const transactions = vi.spyOn(db, 'transaction');
      const result = await searchOn(recorded.db, id);
      expect(result.content).toHaveLength(1);
      const count = transactions.mock.calls.length;
      transactions.mockRestore();
      return { count, statements: recorded.statements.map((one) => one.sql) };
    };
    await sent(); // the first search of a process reads settings it then keeps
    const before = await sent();
    expect(before.statements.join('\n')).not.toMatch(/agent_(sessions|messages)/);
    expect(await sent('another-servers-id')).toEqual(before);
    const ours = await sent(session);
    expect(ours.count).toBe(before.count + 1);
    expect(ours.statements.slice(0, before.statements.length)).toEqual(before.statements);
    const more = ours.statements.slice(before.statements.length);
    expect(more).toEqual([
      expect.stringContaining("set_config('app.workspace_id'"),
      expect.stringContaining('update agent_sessions o set seen_at = now()'),
    ]);
  });

  it('when it fails, the answer of the tool goes out as it is, and the log has no words', async () => {
    const { session, address } = await started();
    await write(address, 'zzwords');
    const { db } = stack.ctx as Ctx;
    const dialect = new PgDialect();
    const broken = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>, config?: undefined) =>
          target.transaction(
            (tx) =>
              fn(
                new Proxy(tx, {
                  get(inner, name, self) {
                    if (name !== 'execute') return Reflect.get(inner, name, self);
                    return (query: SQL) => {
                      const { sql: text } = dialect.sqlToQuery(query);
                      if (text.includes('update agent_sessions o')) throw new Error('zzbroken');
                      return inner.execute(query);
                    };
                  },
                }),
              ),
            config,
          );
      },
    }) as Db;
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) =>
      spy.mockImplementation((...args) => void lines.push(args.join(' '))),
    );
    let result: Json;
    try {
      result = await searchOn(broken, session);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(result).toEqual(await searchOn(db));
    expect(lines.join('\n')).toContain('Messages for a client with no hooks failed');
    expect(lines.join('\n')).not.toMatch(/zzwords|zzbroken/);
    expect((await searchOn(db, session)).content[1].text).toBe(block('zzwords'));
  });

  it('a person, and a client signed in as them, no transaction while messages are off', async () => {
    const through = await wire(stack.ctx?.env.DATABASE_APP_URL as string);
    const db = createDb(through.url, { max: 1 });
    const bearer = await stack.token('admin@test');
    await admin.put('/v1/me/workspace', { workspace: 'kenso' });
    /** How many transactions one request takes, the sign-in's among them. */
    const cost = async (method: string, params: Json = {}, session?: string) => {
      through.reset();
      const ctx = { ...(stack.ctx as Ctx), db };
      const response = await mcpRouter({ ctx }).request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(session ? { 'Mcp-Session-Id': session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const { result } = (await response.json()) as Json;
      return { result, id: response.headers.get('Mcp-Session-Id'), commits: through.commits() };
    };
    const info = { name: 'claude-ai', version: '0' };
    const start = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: info };
    const lists = (result: Json) => result.tools.some((tool: Json) => tool.name === 'message');
    const query = { name: 'search', arguments: { query: 'invoices' } };
    try {
      await cost('ping'); // the pool reads the types of the database, once
      const on = await cost('initialize', start);
      expect([on.id, lists((await cost('tools/list')).result)]).toEqual([
        expect.stringMatching(/^ob-/),
        true,
      ]);
      await turn(false);
      const signIn = (await cost('ping')).commits; // on main all three cost this
      const [hi, list] = [await cost('initialize', start), await cost('tools/list')];
      expect([hi.id, lists(list.result)]).toEqual([null, false]);
      expect([hi.commits, list.commits]).toEqual([signIn, signIn]);
      // Nor does a session that is left from when they were on pay for each call of a tool.
      await cost('tools/call', query);
      const { commits } = await cost('tools/call', query);
      expect((await cost('tools/call', query, on.id as string)).commits).toBe(commits);
    } finally {
      await turn(true);
      await closeDb(db);
      through.close();
    }
  });
});
