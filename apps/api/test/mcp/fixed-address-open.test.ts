// DEV-34828, the third security check: while a fixed address is open, which is
// while its agent has a key that is not limited to a folder, a folder key of that agent is not that
// address. It is decided once, where a caller's own session is found (folderKeyHas in
// packages/domain/src/messages/sessions.ts), and such a key gets one refusal from every route and from
// the tool.
//
// The first test walks them: every input of a route that takes an address, found in the router's own
// document, and every input of the tool, found in its schema, each called with a folder key at an open
// address. Whatever is added to either is walked too, and fails here on anything but the refusal. The
// three after it are the cases the check found: the file notice with a teammate's task line, the
// "ended without an answer" notice taken behind another call, and the line of the key that opens
// everything.
import { ANY_ADDRESS } from '@useonebrain/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openApiInfo } from '../../src/app.ts';
import { type Json, type Rest, rest, type Stack, startStack } from '../acceptance/helpers.ts';
import { testApp } from '../helpers.ts';

let stack: Stack;
let admin: Rest;
let mate: Rest; // an agent of admin@test with hooks: the owner's own agent
let boss: string; // its address
let bobsAgent: Rest; // a teammate's agent
let bobsAddress: string;

const refusal = (address: string) => ({
  code: 'forbidden',
  message: `This key is limited to one folder, and ${address} is open to its whole agent: only a key that opens everything is ${address}. This key messages as a session of its own`,
});

const headers = (bearer: string, session?: string) => ({
  Authorization: `Bearer ${bearer}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  ...(session ? { 'Mcp-Session-Id': session } : {}),
});
const mcp = (method: string, params: Json, bearer: string, session?: string) =>
  fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: headers(bearer, session),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
type Said = { isError: boolean; texts: string[]; all: string };
/** A call of a tool: whether it failed, each text it answered, and all of it as one. */
const tool = async (name: string, args: Json, bearer: string, session?: string): Promise<Said> => {
  const response = await mcp('tools/call', { name, arguments: args }, bearer, session);
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as Json;
  const texts = result.content.map((item: Json) => item.text as string);
  return { isError: result.isError === true, texts, all: texts.join('\n') };
};
/** What a failed call of the tool said was wrong. */
const errorOf = (said: Said): Json =>
  said.isError ? JSON.parse(said.texts[0] as string).error : undefined;
/** The id /mcp gives a client with no hooks: its session of its own. */
const connect = async (bearer: string): Promise<string> => {
  const hello = await mcp(
    'initialize',
    {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-ai', version: '0' },
    },
    bearer,
  );
  const given = hello.headers.get('Mcp-Session-Id');
  expect(given).toMatch(/^ob-/);
  return given as string;
};

const session = async (as: Rest, name: string, more: Json = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: name,
    state: 'working',
    ...more,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
const sent = async (as: Rest, body: Json): Promise<Json> => {
  const reply = await as.post('agent-messages', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0];
};
const keyOf = async (id: string, body: Json = {}) => {
  const made = await admin.post(`agents/${id}/keys`, body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { key: made.body.key as string, keyId: made.body.keyId as string };
};
/**
 * An agent of admin@test with a key that opens everything, a key for one folder, and a fixed address:
 * the case all of this is about.
 */
const both = async (name: string) => {
  const made = await admin.post('agents', { name, owner: 'admin@test' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.id as string;
  const wide = await keyOf(id);
  const narrow = await keyOf(id, { pathPrefix: 'narrow' });
  const address = `${name}-bot`;
  const named = await admin.put(`agents/${id}/address`, { address });
  expect(named.status, JSON.stringify(named.body)).toBe(200);
  return { id, address, wide, narrow };
};
/** The address closes: its key that opens everything is revoked, and the folder key is left. */
const close = async (agent: { id: string; address: string; wide: { keyId: string } }) => {
  expect((await admin.del(`agents/${agent.id}/keys/${agent.wide.keyId}`)).status).toBe(204);
  const [row] = await stack.adminSql`
    select limited from agent_sessions where address = ${agent.address} and fixed`;
  expect(row?.limited).toBe(true);
};
/** What One Brain and others wrote to an address, as the database has it, oldest first. */
const mail = async (address: string) => {
  const rows = await stack.adminSql`
    select m.id, m.kind, m.state from agent_messages m join agent_sessions s on s.id = m.to_id
     where s.address = ${address} order by m.created_at, m.id`;
  return rows.map((row) => ({
    id: row.id as string,
    kind: row.kind as string,
    state: row.state as string,
  }));
};
/** Everything the database holds of an address that a call could have changed. */
const stateOf = async (address: string) => {
  const [row] = await stack.adminSql`
    select to_jsonb(s) as session,
           (select coalesce(jsonb_agg(jsonb_build_array(m.id, m.state, m.delivered_at, m.answered_at)
                                      order by m.id), '[]')
              from agent_messages m where m.to_id = s.id) as got,
           (select count(*)::int from agent_messages m where m.from_id = s.id) as wrote,
           (select count(*)::int from agent_files f where f.session_id = s.id) as files,
           (select count(*)::int from agent_overlaps o where s.id in (o.first_id, o.second_id)) as pairs,
           (select count(*)::int from agent_sessions b where b.root_id = s.id and b.id <> s.id) as below
      from agent_sessions s where s.address = ${address} and s.fixed`;
  return JSON.stringify(row);
};
/** A request that may open a line: what it answered within three seconds. */
const asked = async (
  method: string,
  url: string,
  key: string,
  body?: Json,
): Promise<{ status: number; body: Json }> => {
  const abort = new AbortController();
  const response = await fetch(`${stack.url}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: abort.signal,
  });
  const timer = setTimeout(() => abort.abort(), 3_000);
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = 'a line that stays open';
  }
  clearTimeout(timer);
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: the text itself.
  }
  return { status: response.status, body: parsed };
};
/** An open line of an address: what came down it so far, and a wait for a word in it. */
const lineOf = async (address: string, key: string) => {
  const abort = new AbortController();
  const response = await fetch(
    `${stack.url}/v1/workspaces/kenso/agent-messages/line?session=${address}`,
    { headers: { Authorization: `Bearer ${key}` }, signal: abort.signal },
  );
  expect(response.status).toBe(200);
  let text = '';
  let over = false;
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(chunk, { stream: true });
      }
    } catch {
      // Closed below.
    }
    over = true;
  })();
  return {
    text: () => text,
    over: () => over,
    /** Whether the word came within that time. */
    has: async (word: string, ms: number): Promise<boolean> => {
      const until = Date.now() + ms;
      while (!text.includes(word) && !over && Date.now() < until) {
        await new Promise((done) => setTimeout(done, 50));
      }
      return text.includes(word);
    },
    close: async () => {
      abort.abort();
      await reading;
    },
  };
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  expect((await admin.post('members', { email: 'bob@test', role: 'editor' })).status).toBe(201);
  const bob = rest(stack, await stack.token('bob@test'));
  const mates = await admin.post('agents', { name: 'claude-code', owner: 'admin@test' });
  mate = rest(stack, (await keyOf(mates.body.id)).key);
  const bobs = await bob.post('agents', { name: 'bob-laptop', owner: 'bob@test' });
  const bobsKey = await bob.post(`agents/${bobs.body.id}/keys`, {});
  bobsAgent = rest(stack, bobsKey.body.key as string);
  expect((await admin.patch('/v1/workspaces/kenso', { agentMessages: true })).status).toBe(200);
  boss = await session(mate, 'boss');
  bobsAddress = await session(bobsAgent, 'bobs', {
    repo: 'acme-app',
    branch: 'bob/marmot-branch',
    task: 'Secret marmot task for the client',
  });
}, 300_000);
afterAll(() => stack?.stop());

// ---- The walk -------------------------------------------------------------------------------------

type Schema = {
  $ref?: string;
  type?: string;
  pattern?: string;
  format?: string;
  enum?: string[];
  minimum?: number;
  anyOf?: Schema[];
  items?: Schema;
  required?: string[];
  properties?: Record<string, Schema>;
};
type Operation = {
  parameters?: { name: string; in: string; required?: boolean; schema: Schema }[];
  requestBody?: { content?: Record<string, { schema: Schema }> };
};
type Found = {
  /** How a failure names it: "POST agent-messages body.from". */
  name: string;
  method: string;
  path: string;
  where: 'path' | 'query' | 'body';
  input: string;
  /** The parameters of the route, or the one shape of its body this input is in. */
  parameters: NonNullable<Operation['parameters']>;
  body?: Schema;
};

const ADDRESS_PATTERN = ANY_ADDRESS.source;
/** Every input of a route that takes an address a fixed one can be: read from the router's document. */
function addressInputs(): Found[] {
  const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, Schema> };
  };
  const whole = (schema: Schema): Schema =>
    schema.$ref
      ? (doc.components.schemas[schema.$ref.split('/').at(-1) as string] as Schema)
      : schema;
  const takesAddress = (schema: Schema): boolean =>
    whole(schema).pattern === ADDRESS_PATTERN ||
    (whole(schema).anyOf ?? []).some((one) => takesAddress(one));
  const found: Found[] = [];
  for (const [path, operations] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      const parameters = operation.parameters ?? [];
      const route = `${method.toUpperCase()} ${path.split('/').slice(4).join('/')}`;
      for (const parameter of parameters) {
        if (!takesAddress(parameter.schema)) continue;
        const where = parameter.in as 'path' | 'query';
        const input = parameter.name;
        found.push({ name: `${route} ${where}.${input}`, method, path, where, input, parameters });
      }
      const body = operation.requestBody?.content?.['application/json']?.schema;
      if (!body) continue;
      const shapes = whole(body).anyOf ?? [whole(body)];
      for (const [i, shape] of shapes.map(whole).entries()) {
        for (const [input, schema] of Object.entries(shape.properties ?? {})) {
          if (!takesAddress(schema)) continue;
          const name = `${route} body.${input}${shapes.length > 1 ? ` (shape ${i + 1})` : ''}`;
          found.push({ name, method, path, where: 'body', input, parameters, body: shape });
        }
      }
    }
  }
  return found;
}

/**
 * The two inputs that name whom the caller writes to or talks with, and never who the caller is. There
 * a folder key names its agent's open address as it names any other agent of its owner, from a session
 * of its own. Every other input that takes an address, also one that is added later, is who the caller
 * is, or whose mail it asks for: the refusal.
 */
const OTHER_END = ['POST agent-messages body.to', 'GET agent-messages query.with'];

describe('a folder key at an open fixed address', () => {
  it('is refused in one way by every input of a route and of the tool that names or finds the address', async () => {
    const agent = await both('open');
    const ADDRESS = agent.address;
    const REFUSED = { error: refusal(ADDRESS) };
    const narrow = rest(stack, agent.narrow.key);
    // A session of the folder key's own, as it has on `main`.
    const mine = await session(narrow, 'narrow-own');
    // What waits at the address: a teammate's note and question, and a note of its owner's agent.
    const WORDS = ['quokka', 'numbat', 'dugong'];
    await sent(bobsAgent, { from: bobsAddress, to: ADDRESS, text: 'The quokka plan' });
    const question = await sent(bobsAgent, {
      from: bobsAddress,
      to: ADDRESS,
      text: 'Which numbat?',
      needsReply: true,
    });
    await sent(mate, { from: boss, to: ADDRESS, text: 'A dugong note' });
    // The teammate changed a file: whoever reports it as the address is told the teammate's task line.
    const touched = await bobsAgent.post('agent-files', {
      session: bobsAddress,
      repo: 'acme-app',
      path: 'src/billing.ts',
      branch: 'bob/marmot-branch',
    });
    expect(touched.status, JSON.stringify(touched.body)).toBe(204);
    const waits = await mail(ADDRESS);
    expect(waits.map(({ kind, state }) => `${kind} ${state}`)).toEqual([
      'note ready',
      'question ready',
      'note ready',
    ]);
    const ids = waits.map(({ id }) => id);
    const before = await stateOf(ADDRESS);

    // A value for each input a request needs: the folder key's own session wherever another address
    // goes, a message that waits at the address wherever an id goes, the teammate's file and the
    // teammate's question.
    const VALUES: Record<string, string> = {
      repo: 'acme-app',
      path: 'src/billing.ts',
      replyTo: question.ref,
      text: 'From the folder key',
    };
    const sample = (name: string, schema: Schema): Json => {
      const options = schema.anyOf ?? [schema];
      if (options.some((one) => one.pattern === ADDRESS_PATTERN)) return mine;
      const [one] = options as [Schema];
      if (one.enum) return one.enum[0];
      if (one.type === 'array') return [sample(name, one.items ?? {})];
      if (one.type === 'boolean') return true;
      if (one.type === 'integer' || one.type === 'number') return one.minimum ?? 1;
      if (one.format === 'uuid') return ids[0];
      return VALUES[name] ?? 'x';
    };
    const request = (found: Found) => {
      const given = (name: string, schema: Schema) =>
        name === found.input ? ADDRESS : sample(name, schema);
      let url = found.path.replace('{workspace}', 'kenso');
      const query = new URLSearchParams();
      for (const { name, in: where, required, schema } of found.parameters) {
        if (name === 'workspace') continue;
        const mine = where === found.where && name === found.input;
        if (where === 'path') url = url.replace(`{${name}}`, String(given(name, schema)));
        else if (required || mine) query.set(name, String(given(name, schema)));
      }
      const body = found.body && {
        ...Object.fromEntries(
          (found.body.required ?? []).map((name) => [
            name,
            sample(name, found.body?.properties?.[name] ?? {}),
          ]),
        ),
        ...(found.where === 'body' ? { [found.input]: ADDRESS } : {}),
      };
      return { url: query.size > 0 ? `${url}?${query}` : url, body };
    };

    const found = addressInputs();
    // The walk reads the router: these are what it found on the day it was written, and whatever is
    // added is walked as well.
    expect(found.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'GET agent-sessions query.from',
        'GET agent-messages query.with',
        'GET agent-messages/waiting query.session',
        'GET agent-messages/line query.session',
        'POST agent-messages body.from (shape 1)',
        'POST agent-messages body.to (shape 1)',
        'POST agent-messages body.from (shape 2)',
        'POST agent-messages body.to (shape 2)',
        'POST agent-messages/received body.session',
        'POST agent-files body.session',
      ]),
    );
    const others: Record<string, { status: number; body: Json }> = {};
    const answers: Record<string, unknown> = {};
    for (const one of found) {
      const { url, body } = request(one);
      const reply = await asked(one.method.toUpperCase(), url, agent.narrow.key, body);
      if (OTHER_END.some((name) => one.name.startsWith(name))) others[one.name] = reply;
      else answers[one.name] = [reply.status, reply.body];
    }
    // THE ONE REFUSAL, from every route.
    expect(answers).toEqual(
      Object.fromEntries(Object.keys(answers).map((name) => [name, [403, REFUSED]])),
    );
    expect(Object.keys(answers).length).toBeGreaterThanOrEqual(7);
    // The address as the other end: written to as any agent of its owner is, and nothing of its mail.
    expect(Object.keys(others).sort()).toEqual([
      'GET agent-messages query.with',
      'POST agent-messages body.to (shape 1)',
      'POST agent-messages body.to (shape 2)',
    ]);
    const wrote = others['POST agent-messages body.to (shape 1)'];
    expect([wrote?.status, wrote?.body.data[0].to]).toEqual([201, ADDRESS]);
    // An answer to a question that was asked of the address: there is no such question for this key.
    expect(others['POST agent-messages body.to (shape 2)']).toEqual({
      status: 404,
      body: { error: { code: 'not_found', message: 'No such question' } },
    });
    // Its log with the address: what its own session wrote to it, whenever in the walk that was.
    expect(others['GET agent-messages query.with']?.status).toBe(200);
    const log = await narrow.get(`agent-messages?with=${ADDRESS}&limit=100`);
    expect(log.body.data.map((one: Json) => [one.from, one.to, one.text])).toEqual([
      [mine, ADDRESS, 'From the folder key'],
    ]);
    others.log = log;
    for (const word of [...WORDS, ...ids]) {
      expect(JSON.stringify([answers, others]).includes(word), word).toBe(false);
    }

    // The tool: every input its schema has, in every combination, without the session /mcp gives a
    // client and so as the address itself, each time also with the `from` onebrain mcp fills in.
    const listed = await mcp('tools/list', {}, agent.narrow.key);
    const { result } = (await listed.json()) as Json;
    const schema = result.tools.find((one: Json) => one.name === 'message').inputSchema;
    const inputs = Object.keys(schema.properties);
    expect(inputs).toEqual(expect.arrayContaining(['find', 'take', 'to', 'text', 'reply_to']));
    const value = (name: string): Json => {
      const one = schema.properties[name];
      if (one.type === 'boolean') return true;
      const fits: Json = { to: ADDRESS, reply_to: question.ref, find: 'bot' };
      // A time: what is none is wrong for everybody, and said before anybody is looked up.
      return { ...fits, busy_until: '2027-01-05T14:30:00Z' }[name] ?? 'From the folder key';
    };
    const refusedWith = new Set<string>();
    const wrong: string[] = [];
    for (let set = 1; set < 2 ** inputs.length; set += 1) {
      const names = inputs.filter((_, i) => set & (2 ** i));
      const args = Object.fromEntries(names.map((name) => [name, value(name)]));
      for (const call of [args, { ...args, from: ADDRESS }]) {
        const said = await tool('message', call, agent.narrow.key);
        const error = errorOf(said);
        if (JSON.stringify(error) === JSON.stringify(refusal(ADDRESS))) {
          for (const name of Object.keys(call)) refusedWith.add(name);
          expect(said.texts, JSON.stringify(call)).toHaveLength(1);
          continue;
        }
        // Anything else is a call that is wrong for everybody, and said before anybody is looked up:
        // the key that opens everything hears the same words for it.
        const same = errorOf(await tool('message', call, agent.wide.key));
        if (error?.code !== 'invalid_request' || JSON.stringify(same) !== JSON.stringify(error)) {
          wrong.push(`${JSON.stringify(call)}: ${said.all}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Each input was in a call that got as far as the refusal.
    expect([...refusedWith].sort()).toEqual([...inputs, 'from'].sort());

    // Nothing of it touched the address: its session, its mail, its files, and nothing written as it.
    const after = JSON.parse(await stateOf(ADDRESS));
    const was = JSON.parse(before);
    expect(after.got.filter(([id]: [string]) => ids.includes(id))).toEqual(was.got);
    expect({ ...after, got: [] }).toEqual({ ...was, got: [] });
    // One more waits there: what the folder key's own session wrote to it.
    expect((await mail(ADDRESS)).map(({ kind, state }) => `${kind} ${state}`)).toEqual([
      'note ready',
      'question ready',
      'note ready',
      'note ready',
    ]);
    // And the teammate was told nothing: nobody changed the file as the address.
    expect(await mail(bobsAddress)).toEqual([]);

    // As a client of its own, with the session /mcp gave it, the key works as any folder key does.
    const own = await connect(agent.narrow.key);
    const took = await tool('message', { take: true }, agent.narrow.key, own);
    expect(took.isError, took.all).toBe(false);
    const { you } = JSON.parse(took.texts[0] as string);
    expect(JSON.parse(took.texts[0] as string)).toEqual({ you, messages: 0 });
    expect(you).not.toBe(ADDRESS);
    const toOwner = await tool(
      'message',
      { to: boss, text: 'To my owner’s agent' },
      agent.narrow.key,
      own,
    );
    expect(JSON.parse(toOwner.texts[0] as string)).toEqual({ sent: boss });
    const toAddress = await tool(
      'message',
      { to: ADDRESS, text: 'To the address' },
      agent.narrow.key,
      own,
    );
    expect(JSON.parse(toAddress.texts[0] as string)).toEqual({ sent: ADDRESS });
    const answer = await tool(
      'message',
      { reply_to: question.ref, text: 'An answer' },
      agent.narrow.key,
      own,
    );
    expect(errorOf(answer)).toEqual({ code: 'not_found', message: 'No such question' });
    const finds = await tool('message', { find: 'open' }, agent.narrow.key, own);
    expect(finds.isError, finds.all).toBe(false);
    const listing = await tool('list', {}, agent.narrow.key, own);
    for (const said of [took, toOwner, toAddress, answer, listing]) {
      for (const word of WORDS) expect(said.all.includes(word), word).toBe(false);
    }
    // The key that opens everything is the address: it takes all that waited, the question first.
    const all = await tool('message', { take: true }, agent.wide.key);
    expect(JSON.parse(all.texts[0] as string)).toEqual({ you: ADDRESS, messages: 5 });
    for (const word of [...WORDS, 'From the folder key', 'To the address']) {
      expect(all.all.includes(word), word).toBe(true);
    }
  }, 300_000);
});

// ---- The three cases the check found ----------------------------------------------------------------

describe('what the third check found', () => {
  it('1. a file notice with a teammate’s task line is not read by a folder key, and no file is reported as the address', async () => {
    const agent = await both('files');
    const ADDRESS = agent.address;
    const narrow = rest(stack, agent.narrow.key);
    const wide = rest(stack, agent.wide.key);
    const report = (as: Rest, from: string, path: string) =>
      as.post('agent-files', { session: from, repo: 'acme-app', path });
    for (const path of ['src/ledger.ts', 'src/tax.ts']) {
      expect((await report(bobsAgent, bobsAddress, path)).status).toBe(204);
    }
    const toldBob = (await mail(bobsAddress)).length;

    // The folder key reports the teammate's file as the address: refused, and nobody is told.
    const refused = await report(narrow, ADDRESS, 'src/ledger.ts');
    expect([refused.status, refused.body]).toEqual([403, { error: refusal(ADDRESS) }]);
    expect(await mail(ADDRESS)).toEqual([]);
    expect((await mail(bobsAddress)).length).toBe(toldBob);

    // The key that opens everything reports it: the address gets the notice, with the task line.
    expect((await report(wide, ADDRESS, 'src/ledger.ts')).status).toBe(204);
    const [notice] = await mail(ADDRESS);
    expect([notice?.kind, notice?.state]).toEqual(['notice', 'ready']);
    expect((await mail(bobsAddress)).length).toBe(toldBob + 1);
    // The folder key reads it nowhere: not as waiting mail, in no log, by no take, behind no call.
    const own = await connect(agent.narrow.key);
    const reads = [
      await narrow.get(`agent-messages/waiting?session=${ADDRESS}`),
      await narrow.post('agent-messages/received', { session: ADDRESS, ids: [notice?.id] }),
      await narrow.get('agent-messages?limit=100'),
      await narrow.get(`agent-messages?with=${ADDRESS}&limit=100`),
      await narrow.get(`agent-messages?with=${bobsAddress}&limit=100`),
      await narrow.get(`agent-messages?before=${notice?.id}&limit=100`),
    ];
    expect(reads.map((reply) => [reply.status, reply.body])).toEqual([
      [403, { error: refusal(ADDRESS) }],
      [403, { error: refusal(ADDRESS) }],
      [200, { data: [] }],
      [200, { data: [] }],
      [200, { data: [] }],
      [200, { data: [] }],
    ]);
    const tools = [
      await tool('message', { take: true }, agent.narrow.key),
      await tool('message', { take: true }, agent.narrow.key, own),
      await tool('list', {}, agent.narrow.key, own),
    ];
    for (const said of tools) {
      for (const word of ['marmot', 'ledger', bobsAddress]) {
        expect(said.all.includes(word), `${word} in ${said.all}`).toBe(false);
      }
    }
    expect(errorOf(tools[0] as Said)).toEqual(refusal(ADDRESS));
    expect((await mail(ADDRESS)).map(({ state }) => state)).toEqual(['ready']);
    // The key that opens everything reads it, as before.
    const waiting = await wide.get(`agent-messages/waiting?session=${ADDRESS}`);
    expect(waiting.body.data.map((one: Json) => one.show).join('\n')).toContain(
      `src/ledger.ts in acme-app was also changed by ${bobsAddress}`,
    );
    expect(JSON.stringify(waiting.body)).toContain('Secret marmot task for the client');

    // Two more notices wait when the address closes: one that names the teammate, and one that names
    // an agent of its owner alone.
    expect((await report(mate, boss, 'src/okapi.ts')).status).toBe(204);
    expect((await report(wide, ADDRESS, 'src/tax.ts')).status).toBe(204);
    expect((await report(wide, ADDRESS, 'src/okapi.ts')).status).toBe(204);
    // One command changed a file of each: at a fixed address that is two notices, one that names the
    // owner's agent and one that names the teammate's, never one that names both.
    expect((await report(bobsAgent, bobsAddress, 'src/zebu.ts')).status).toBe(204);
    expect((await report(mate, boss, 'src/yak.ts')).status).toBe(204);
    const mixed = await wide.post('agent-files', {
      session: ADDRESS,
      repo: 'acme-app',
      path: 'src/yak.ts',
      also: ['src/zebu.ts'],
    });
    expect(mixed.status, JSON.stringify(mixed.body)).toBe(204);
    const about = await stack.adminSql`
      select a.address from agent_messages m
        join agent_sessions t on t.id = m.to_id join agent_sessions a on a.id = m.about_id
       where t.address = ${ADDRESS} order by m.created_at, a.address = ${boss}`;
    expect(about.map((row) => row.address)).toEqual([
      bobsAddress,
      bobsAddress,
      boss,
      bobsAddress,
      boss,
    ]);
    await close(agent);
    // Now the folder key is the address, and hears what names its owner's agents alone.
    const shut = await narrow.get(`agent-messages/waiting?session=${ADDRESS}`);
    expect(shut.status, JSON.stringify(shut.body)).toBe(200);
    const shows = shut.body.data.map((one: Json) => one.show as string);
    expect(shows).toHaveLength(2);
    expect(shows[0]).toContain(`src/okapi.ts in acme-app was also changed by ${boss}`);
    expect(shows[1]).toContain(`src/yak.ts in acme-app was also changed by ${boss}`);
    const log = await narrow.get('agent-messages?limit=100');
    expect(log.body.data.map((one: Json) => one.text.split(' ')[0]).sort()).toEqual([
      'src/okapi.ts',
      'src/yak.ts',
    ]);
    expect(JSON.stringify([shut.body, log.body])).not.toMatch(/marmot|ledger|tax|zebu/);
    expect(JSON.stringify([shut.body, log.body]).includes(bobsAddress)).toBe(false);
    const taken = await tool('message', { take: true }, agent.narrow.key);
    expect(JSON.parse(taken.texts[0] as string)).toEqual({ you: ADDRESS, messages: 2 });
    expect(taken.all).not.toMatch(/marmot|ledger|tax|zebu/);
    const states = await stack.adminSql`
      select a.address = ${boss} as own, m.state from agent_messages m
        join agent_sessions t on t.id = m.to_id join agent_sessions a on a.id = m.about_id
       where t.address = ${ADDRESS} order by m.created_at, a.address = ${boss}`;
    expect(states.map((row) => `${row.own ? 'own' : 'teammate'} ${row.state}`)).toEqual([
      'teammate ready',
      'teammate ready',
      'own delivered',
      'teammate ready',
      'own delivered',
    ]);
  }, 120_000);

  it('2. "ended without an answer" for the key that asked is not taken by a folder key behind another call', async () => {
    const agent = await both('asker');
    const ADDRESS = agent.address;
    const narrow = rest(stack, agent.narrow.key);
    // The key that opens everything asks a sub-agent of the teammate's, which ends without an answer.
    const sub = await session(bobsAgent, 'bobs', { agent: 'lemur-helper' });
    const question = await tool(
      'message',
      { to: sub, text: 'Which lemur?', needs_reply: true },
      agent.wide.key,
    );
    expect(question.isError, question.all).toBe(false);
    await session(bobsAgent, 'bobs', { agent: 'lemur-helper', state: 'ended' });
    const [notice] = await mail(ADDRESS);
    expect([notice?.kind, notice?.state]).toEqual(['notice', 'ready']);

    // The folder key's next call of a tool, with the session /mcp gave it, carries nothing of it.
    const own = await connect(agent.narrow.key);
    const calls = [
      await tool('list', {}, agent.narrow.key, own),
      await tool('message', { take: true }, agent.narrow.key, own),
      await tool('message', { find: 'lemur' }, agent.narrow.key, own),
      await tool('list', {}, agent.narrow.key),
    ];
    for (const said of calls) {
      expect(said.all).not.toMatch(/ended without an answer/);
      expect(said.all.includes(sub), said.all).toBe(false);
    }
    const reads = [
      await narrow.get(`agent-messages/waiting?session=${ADDRESS}`),
      await narrow.post('agent-messages/received', { session: ADDRESS, ids: [notice?.id] }),
      await narrow.get('agent-messages?limit=100'),
    ];
    expect(reads.map((reply) => [reply.status, reply.body])).toEqual([
      [403, { error: refusal(ADDRESS) }],
      [403, { error: refusal(ADDRESS) }],
      [200, { data: [] }],
    ]);
    // It still waits, for the key that asked: that one takes it.
    expect((await mail(ADDRESS)).map(({ state }) => state)).toEqual(['ready']);
    const taken = await tool('message', { take: true }, agent.wide.key);
    expect(taken.all).toContain(`${sub} ended without an answer`);
    expect((await mail(ADDRESS)).map(({ state }) => state)).toEqual(['delivered']);

    // Two more wait when the address closes: about the teammate's sub-agent again, and about one
    // of its owner's agent.
    const subTwo = await session(bobsAgent, 'bobs', { agent: 'lemur-two' });
    const ownSub = await session(mate, 'boss', { agent: 'okapi-helper' });
    for (const to of [subTwo, ownSub]) {
      const asking = await tool(
        'message',
        { to, text: 'And which one now?', needs_reply: true },
        agent.wide.key,
      );
      expect(asking.isError, asking.all).toBe(false);
    }
    await session(bobsAgent, 'bobs', { agent: 'lemur-two', state: 'ended' });
    await session(mate, 'boss', { agent: 'okapi-helper', state: 'ended' });
    await close(agent);
    const shut = await narrow.get(`agent-messages/waiting?session=${ADDRESS}`);
    expect(shut.status, JSON.stringify(shut.body)).toBe(200);
    expect(shut.body.data.map((one: Json) => one.show.replace(/answer="[^"]*"/, 'answer'))).toEqual(
      [
        `<onebrain-message from="One Brain" answer>${ownSub} ended without an answer. Its orchestrator is ${boss}: ask there if you still need one.</onebrain-message>`,
      ],
    );
    // Its log has what it hears, and nothing of the two the teammate's sub-agents left: not the notice
    // that was taken while the address was open either.
    const log = await narrow.get('agent-messages?limit=100');
    const texts = log.body.data.map((one: Json) => one.text as string);
    expect(texts.filter((text: string) => text.includes('ended without an answer'))).toEqual([
      `${ownSub} ended without an answer. Its orchestrator is ${boss}: ask there if you still need one.`,
    ]);
    expect(JSON.stringify(log.body)).not.toMatch(/lemur/);
    expect(JSON.stringify([shut.body, log.body]).includes(sub)).toBe(false);
    expect(JSON.stringify([shut.body, log.body]).includes(subTwo)).toBe(false);
  }, 120_000);

  it('3. the line of the key that opens everything stays open when a folder key asks for one', async () => {
    const agent = await both('lined');
    const ADDRESS = agent.address;
    const line = await lineOf(ADDRESS, agent.wide.key);
    try {
      await sent(bobsAgent, {
        from: bobsAddress,
        to: ADDRESS,
        text: 'Before the folder key asked',
      });
      expect(await line.has('Before the folder key asked', 10_000)).toBe(true);
      // The folder key asks for the line of the address, twice: refused, and no line is closed.
      for (let i = 0; i < 2; i += 1) {
        const refused = await asked(
          'GET',
          `/v1/workspaces/kenso/agent-messages/line?session=${ADDRESS}`,
          agent.narrow.key,
        );
        expect([refused.status, refused.body]).toEqual([403, { error: refusal(ADDRESS) }]);
      }
      expect(line.over()).toBe(false);
      await sent(bobsAgent, { from: bobsAddress, to: ADDRESS, text: 'After the folder key asked' });
      expect(await line.has('After the folder key asked', 10_000)).toBe(true);
      expect(line.over()).toBe(false);
    } finally {
      await line.close();
    }
  }, 120_000);
});
