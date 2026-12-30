import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBearer, SignedOut } from '../src/client.ts';
import mcp, { bridge } from '../src/commands/mcp.ts';
import { configDir } from '../src/config.ts';
import { createCredentialStore } from '../src/credentials.ts';
import { clearDevice, saveDevice } from '../src/device.ts';
import { mailDir, makeMail, writeCard } from '../src/messages/mail.ts';
import { LATE_COUNTS_MS, noteAnswer, noteBrief, noteNoAnswer } from '../src/start-late.ts';
import { fakeFetch, homeVars, rotatingIssuer, serveFake } from './helpers.ts';
import {
  askedOf,
  goOnAs,
  type MessagesServer,
  messagesHome,
  messagesServer,
  repository,
  startHook,
} from './messages-server.ts';

/** Whether the module that finds the sessions of other clients was loaded. */
const loaded = vi.hoisted(() => ({ ownSessions: false }));
vi.mock('../src/messages/own-sessions.ts', (original) => {
  loaded.ownSessions = true;
  return original();
});

const URL_ = 'https://onebrain.test';
const ISSUER = 'https://issuer.test';
// Built at run time: never a key-shaped literal in a file.
const KEY = ['ob', 'bridge', 'test'].join('_');
const SECRET = 'Acme moved its renewal to April';

type Message = Record<string, unknown> & { id?: unknown; result?: unknown; error?: unknown };
type Sent = { url: string; headers: Headers; message: Message; signal: AbortSignal };
type Answer = (sent: Sent) => Response | Promise<Response>;

const call = (id: number | string, name = 'search') => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: { query: SECRET } },
});
const initialize = (id: number, protocolVersion = '2025-11-25') => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } },
});
const listTools = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list' });
const result = (id: unknown, value: unknown = {}) => ({ jsonrpc: '2.0', id, result: value });
const unreachable = (id: unknown) => ({
  jsonrpc: '2.0',
  id,
  error: { code: -32603, message: 'One Brain is not reachable' },
});
/** What a tool call gets when it was sent and no answer came: it may have been done. */
const late = (id: unknown) => ({
  jsonrpc: '2.0',
  id,
  error: {
    code: -32603,
    message: 'One Brain did not answer in time; the call may still have gone through',
  },
});

const offline: Answer = () => {
  throw new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
  });
};
/** A server that takes the request and never answers. */
const silent: Answer = ({ signal }) =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
/** A body that arrives in these pieces, as bytes. */
const stream = (chunks: Uint8Array[], contentType = 'text/event-stream; charset=utf-8') =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { headers: { 'content-type': contentType } },
  );

/** An answer whose head has arrived and whose body comes as the test pushes it, until the request is given up. */
function feed({ signal }: Sent, contentType = 'text/event-stream') {
  let push = (_text: string) => {};
  let close = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (text) => controller.enqueue(Buffer.from(text));
      close = () => controller.close();
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  const response = new Response(body, { headers: { 'content-type': contentType } });
  return { response, push, close };
}

/** A promise a test settles when it wants to. */
function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const newHome = () => mkdtempSync(join(tmpdir(), 'onebrain-bridge-'));
const copyFile = (home: string) => join(configDir(home), 'mcp-tools.json');

/** A login saved for URL_, as onebrain login leaves it. */
const login = (accessToken: string, expiresInMs: number, issuer = ISSUER) => ({
  url: URL_,
  issuer,
  clientId: 'cli',
  audience: null,
  accessToken,
  refreshToken: 'rt-1',
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
});
/** A home with that login in it, and what signs in with it: no key, and no keychain. */
async function saved(expiresInMs: number, issuer = ISSUER) {
  const home = newHome();
  const env = { ...homeVars(home), PATH: '', ONEBRAIN_URL: `${URL_}/` };
  const store = createCredentialStore({ home, env });
  await store.save(login('at-1', expiresInMs, issuer));
  return { home, env, store };
}
const noKey = { ONEBRAIN_API_KEY: '' };
/** What onebrain connect leaves on a machine: its own key, for URL_. */
const device = { url: URL_, workspace: 'kenso', key: 'ob_device', agentId: 'a1' };

/** A bridge with an in-memory stdin and stdout, whose server is `answer`. */
function start(
  answer: Answer,
  home = newHome(),
  env: Record<string, string> = {},
  issuer: typeof fetch = fakeFetch({}),
) {
  const stdin = new PassThrough();
  const sent: Sent[] = [];
  let out = '';
  let err = '';
  const done = bridge({
    input: stdin,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    env: { ...homeVars(home), PATH: '', ONEBRAIN_URL: URL_, ONEBRAIN_API_KEY: KEY, ...env },
    home,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin === ISSUER) return issuer(request, init);
      const signal = init?.signal ?? request.signal;
      const message = JSON.parse(await request.text()) as Message;
      const one = { url: request.url, headers: request.headers, message, signal };
      sent.push(one);
      return answer(one);
    }) as typeof fetch,
  });
  /** What stdout holds: every line must be one JSON message, and the last one must end. */
  const lines = () => {
    expect(out === '' || out.endsWith('\n')).toBe(true);
    return out
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Message);
  };
  return {
    home,
    sent,
    done,
    lines,
    raw: () => out,
    stderr: () => err,
    write: (...messages: unknown[]) => {
      for (const message of messages) stdin.write(`${JSON.stringify(message)}\n`);
    },
    stdin,
    /** Waits until stdout holds `count` messages. */
    until: async (count: number) => {
      await vi.waitFor(() => expect(lines().length).toBeGreaterThanOrEqual(count));
      return lines();
    },
    end: async () => {
      stdin.end();
      await done;
      return lines();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('passing messages', () => {
  it('posts a message to /mcp with the bearer and writes a JSON answer as one line', async () => {
    const text = JSON.stringify(result(1, { text: `${SECRET}\nline \u2028 two` }), null, 2);
    const b = start(() => stream([Buffer.from(text)], 'application/json'));
    b.write(call(1));
    expect(await b.end()).toEqual([result(1, { text: `${SECRET}\nline \u2028 two` })]);
    expect(b.raw().split('\n')).toHaveLength(2);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]?.url).toBe(`${URL_}/mcp`);
    expect(b.sent[0]?.message).toEqual(call(1));
    expect(b.sent[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(b.sent[0]?.headers.get('content-type')).toBe('application/json');
    expect(b.sent[0]?.headers.get('accept')).toBe('application/json, text/event-stream');
    expect(b.stderr()).toBe('');
  });

  it('reads a message cut in the middle of a character, and one that holds a line separator', async () => {
    const b = start(({ message }) => Response.json(result(message.id)));
    const odd = { ...call('é1'), params: { name: 'search', arguments: { query: 'a\u2028b' } } };
    const bytes = Buffer.from(`${JSON.stringify(odd)}\r\n`);
    const cut = bytes.indexOf(0xc3) + 1;
    b.stdin.write(bytes.subarray(0, cut));
    await new Promise((resolve) => setImmediate(resolve));
    b.stdin.write(bytes.subarray(cut));
    expect(await b.end()).toEqual([result('é1')]);
    expect(b.sent[0]?.message).toEqual(odd);
  });

  it('writes every message of an event stream, cut in the middle of a character', async () => {
    const note = { jsonrpc: '2.0', method: 'notifications/progress', params: { message: 'é' } };
    const events = Buffer.from(
      `: hello\n\nid: 1\ndata:\n\nevent: message\ndata: ${JSON.stringify(note)}\n\nevent: message\r\ndata: ${JSON.stringify(result(1, { text: 'ü' }))}\r\n\r\n`,
    );
    const first = events.indexOf(0xc3) + 1;
    const second = events.lastIndexOf(0xc3) + 1;
    const b = start(() =>
      stream([
        events.subarray(0, first),
        events.subarray(first, second),
        events.subarray(second, second + 9),
        events.subarray(second + 9),
      ]),
    );
    b.write(call(1));
    expect(await b.end()).toEqual([note, result(1, { text: 'ü' })]);
    expect(b.stderr()).toBe('');
  });

  it('writes nothing for a notification, whatever body its 202 carries', async () => {
    // The One Brain API answers 202 with the body `null`.
    const b = start(({ message }) =>
      message.method === 'notifications/initialized'
        ? Response.json(null, { status: 202 })
        : new Response(null, { status: 202 }),
    );
    b.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    b.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    expect(await b.end()).toEqual([]);
    expect(b.sent).toHaveLength(2);
    expect(b.stderr()).toBe('');
  });

  it('writes nothing when a notification could not be sent', async () => {
    const b = start(offline);
    b.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(await b.end()).toEqual([]);
    expect(b.stderr()).toBe('onebrain mcp: ECONNREFUSED\n');
  });

  it('takes 0 for the id of a request, not for a notification', async () => {
    const b = start(offline);
    b.write(call(0));
    expect(await b.end()).toEqual([unreachable(0)]);
  });

  it('asks for the bearer of every request: a login another process renewed is used at once', async () => {
    const { home, store } = await saved(3_600_000);
    const b = start(({ message }) => Response.json(result(message.id)), home, noKey);
    b.write(call(1));
    await b.until(1);
    await store.save(login('at-9', 3_600_000));
    b.write(call(2));
    await b.end();
    expect(b.sent.map((one) => one.headers.get('authorization'))).toEqual([
      'Bearer at-1',
      'Bearer at-9',
    ]);
  });

  it('sends each message of a batch on its own', async () => {
    const b = start(({ message }) => Response.json(result(message.id)));
    b.write([call(1), call(2)]);
    expect((await b.end()).map((line) => line.id).sort()).toEqual([1, 2]);
  });

  it('sends the questions of a search without the secrets in them, and the rest as it is', async () => {
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const b = start(({ message }) => Response.json(result(message.id)));
    const search = (args: object) => ({ ...call(1), params: { name: 'search', arguments: args } });
    b.write(
      search({ query: `who made ${token}`, also: [`is ${token} dana@acme.com's`, 'x'], limit: 5 }),
    );
    await b.end();
    expect(b.sent[0]?.message.params).toEqual({
      name: 'search',
      arguments: { query: 'who made', also: ["is dana@acme.com's", 'x'], limit: 5 },
    });
  });

  // DEV-32571, the check before the release: only a query that is a string and a list in `also` were
  // looked through, so a secret left in a question written another way, and under any other name.
  it('sends no secret in any string of a search, whatever it is called and however deep', async () => {
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const b = start(({ message }) => Response.json(result(message.id)));
    const search = (args: object, _meta?: object) => ({
      ...call(1),
      params: { name: 'search', arguments: args, _meta },
    });
    b.write([
      search({ query: [`who made ${token}`], also: `is it ${token}`, limit: 5 }),
      search({ query: { text: token }, also: [{ more: token }] }),
      search({ query: 'acme', [token]: 1, filter: { tags: [{ note: `the key ${token}` }] } }),
      search({ query: 'acme' }, { progressToken: token, trace: { ids: [token] } }),
    ]);
    await b.end();
    expect(b.sent).toHaveLength(4);
    expect(JSON.stringify(b.sent.map((one) => one.message))).not.toContain(token);
    expect(b.sent.map((one) => one.message.params)).toContainEqual({
      name: 'search',
      arguments: { query: 'acme' },
      _meta: { progressToken: '[redacted:secret]', trace: { ids: ['[redacted:secret]'] } },
    });
  });

  it('sends a folder and a scope that are named by an id as they are written', async () => {
    const id = '9b2c1f0e7d6a5b4c3d2e1f0a9b8c7d6e';
    const b = start(({ message }) => Response.json(result(message.id)));
    const args = { query: 'acme', folder: `notion/${id}`, scope: [`notion/${id}`, 'handbook'] };
    b.write({ ...call(1), params: { name: 'search', arguments: args } });
    await b.end();
    expect(b.sent[0]?.message.params).toEqual({ name: 'search', arguments: args });
  });

  // DEV-32571: the mask of a key in a path went out, and the server answered that it knows no such
  // folder. A key names none: the agent is told here, in one sentence, and nothing leaves.
  it.each([
    ['folder', (key: string) => ({ folder: `clients/${key}` })],
    ['scope', (key: string) => ({ scope: ['handbook', `a/${key}/notes`] })],
    // The path with the key is the one named, however long the list before it is.
    ['scope', (key: string) => ({ scope: [...Array(40).fill('handbook/long'), `b/${key}`] })],
    ['scope', (key: string) => ({ scope: `https://x.example/cb%3Ftoken%3D${key}%26next` })],
  ])('sends no search whose %s holds a key, and says why', async (name, args) => {
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const b = start(({ message }) => Response.json(result(message.id)));
    b.write({
      ...call(1),
      params: { name: 'search', arguments: { query: 'acme', ...args(token) } },
    });
    b.write(call(2));
    const said = await b.end();
    expect(b.sent.map((one) => one.message.id)).toEqual([2]);
    expect(said).toContainEqual(result(2));
    const refused = said.find((line) => line.id === 1) as { result: Record<string, unknown> };
    expect(refused.result.isError).toBe(true);
    const text = (refused.result.content as { text: string }[])[0]?.text ?? '';
    expect(text.startsWith(`Nothing was searched: "${name}" holds a key (`)).toBe(true);
    expect(text).toContain('[redacted:secret]');
    expect(text).not.toContain('handbook');
    expect(text).not.toContain(token.slice(4, 16));
  });

  it('goes on after a line that is no message, and says so without its content', async () => {
    const b = start(({ message }) => Response.json(result(message.id)));
    b.stdin.write(`${SECRET}\n\n"${SECRET}"\n`);
    b.write(call(1));
    expect(await b.end()).toEqual([result(1)]);
    expect(b.stderr()).toBe('onebrain mcp: parse_error\nonebrain mcp: parse_error\n');
  });

  it('keeps the session and the protocol version the server gave', async () => {
    const b = start(({ message }) =>
      Response.json(result(message.id, { protocolVersion: '2025-06-18' }), {
        headers: message.method === 'initialize' ? { 'mcp-session-id': 's-1' } : {},
      }),
    );
    b.write(initialize(1));
    await b.until(1);
    b.write(call(2));
    await b.until(2);
    b.write(call(3));
    await b.end();
    const headers = b.sent.map((one) => [
      one.headers.get('mcp-session-id'),
      one.headers.get('mcp-protocol-version'),
    ]);
    expect(headers).toEqual([
      [null, null],
      ['s-1', '2025-06-18'],
      ['s-1', '2025-06-18'],
    ]);
  });
});

it('runs requests at the same time and writes the answers as they come', async () => {
  const slow = gate();
  const b = start(async ({ message }) => {
    if (message.id === 1) await slow.promise;
    return Response.json(result(message.id));
  });
  b.write(call(1), call(2));
  expect(await b.until(1)).toEqual([result(2)]);
  slow.resolve();
  expect(await b.end()).toEqual([result(2), result(1)]);
});

describe('when One Brain is not reachable', () => {
  it('answers a tool call with an error, and the next one works', async () => {
    let answer: Answer = offline;
    const b = start((sent) => answer(sent));
    b.write(call(1));
    expect(await b.until(1)).toEqual([unreachable(1)]);
    answer = () => Response.json({ error: { code: 'busy', message: SECRET } }, { status: 503 });
    b.write(call('two'));
    expect((await b.until(2))[1]).toEqual(unreachable('two'));
    answer = ({ message }) => Response.json(result(message.id));
    b.write(call(3));
    expect((await b.end())[2]).toEqual(result(3));
    expect(b.stderr()).toBe('onebrain mcp: ECONNREFUSED\nonebrain mcp: http_503\n');
  });

  const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
  /** Heads and half a body, then nothing. */
  const stalled = (contentType: string, text: string) => (sent: Sent) => {
    const { response, push } = feed(sent, contentType);
    push(text);
    return response;
  };
  /** The same where fetch loses its signal, as in Node 22.23 and 22.24 once memory was cleared up. */
  const deaf = (answer: Answer): Answer => {
    const { signal } = new AbortController();
    return (sent) => answer({ ...sent, signal });
  };

  // A tool call has longer once it is sent: the server may be slow at it, not down.
  it.each<[string, Answer]>([
    ['says nothing', silent],
    ['stops in the middle of a JSON body', stalled('application/json', '{"jsonrpc"')],
    ['opens an event stream and goes quiet', stalled('text/event-stream', ': hello\n\n')],
    ['stops in a JSON body unheard', deaf(stalled('application/json', '{"jsonrpc"'))],
    ['goes quiet in a stream unheard', deaf(stalled('text/event-stream', ': hello\n\n'))],
  ])(
    'answers when the server %s: within 10 seconds, a tool call within 55',
    async (_name, answer) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const b = start(answer);
      b.write(ping(1), initialize(2), listTools(3), call(4));
      await vi.waitUntil(() => b.sent.length === 4);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(b.lines()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      const lines = await b.until(3);
      expect(lines.map((line) => line.id).sort()).toEqual([1, 2, 3]);
      expect(lines).toContainEqual(unreachable(1));
      expect(lines).toContainEqual(result(3, { tools: [] }));
      await vi.advanceTimersByTimeAsync(43_000);
      expect(b.lines()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await b.end())[3]).toEqual(late(4));
      expect(b.stderr()).toBe('onebrain mcp: timeout\n'.repeat(4));
    },
  );

  it('waits for a slow tool call, and for a stream as long as it says something', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = gate();
    let stream: ReturnType<typeof feed> | undefined;
    const b = start(async (sent) => {
      if (sent.message.id === 1) {
        await slow.promise;
        return Response.json(result(1));
      }
      stream = feed(sent);
      return stream.response;
    });
    b.write(call(1), call(2));
    await vi.waitUntil(() => b.sent.length === 2);
    await vi.advanceTimersByTimeAsync(40_000);
    slow.resolve();
    stream?.push(': still at it\n\n');
    expect(await b.until(1)).toEqual([result(1)]);
    await vi.advanceTimersByTimeAsync(40_000);
    stream?.push(`data: ${JSON.stringify(result(2))}\n\n`);
    stream?.close();
    expect(await b.end()).toEqual([result(1), result(2)]);
    expect(b.stderr()).toBe('');
  });

  it('counts the sign-in into the 10 seconds, and sends no call after them', async () => {
    const { home } = await saved(30_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let asked = 0;
    const b = start(offline, home, noKey, (() => {
      asked++;
      return new Promise(() => {});
    }) as typeof fetch);
    b.write(call(1));
    await vi.waitUntil(() => asked === 1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(b.lines()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await b.end()).toEqual([unreachable(1)]);
    expect(b.sent).toEqual([]);
  });

  // The issuer ends the old refresh token as it answers: an answer nobody read would sign the
  // machine out.
  it('gives up on a refresh, but lets the token call it sent finish', async () => {
    const { home, store } = await saved(30_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = gate();
    const issuer = rotatingIssuer();
    const routes = fakeFetch({
      ...issuer.routes,
      'POST /oauth/token': async (request) => {
        const reply = await issuer.routes['POST /oauth/token']?.(request);
        await slow.promise;
        return reply ?? {};
      },
    });
    /** As fetch does: an aborted request gets no answer. */
    const honest = ((input: Request, init?: RequestInit) =>
      Promise.race([
        routes(input, init),
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      ])) as typeof fetch;
    const b = start(({ message }) => Response.json(result(message.id)), home, noKey, honest);
    b.write(call(1));
    await vi.waitUntil(() => issuer.refreshes() === 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await b.until(1)).toEqual([unreachable(1)]);
    slow.resolve();
    await vi.waitUntil(async () => (await store.load(URL_))?.accessToken === 'at-2');
    b.write(call(2));
    expect((await b.end())[1]).toEqual(result(2));
    expect(b.sent[0]?.headers.get('authorization')).toBe('Bearer at-2');
    expect(issuer.refreshes()).toBe(1);
  });

  it('says why on one line, whatever the setting it quotes holds', async () => {
    const b = start(offline, newHome(), { ONEBRAIN_URL: 'http://one\nbrain.test' });
    b.write(call(1));
    expect(await b.end()).toEqual([unreachable(1)]);
    expect(b.stderr()).toMatch(
      /^onebrain mcp: sign_in: ONEBRAIN_URL \(http:\/\/one brain\.test\).*\n$/,
    );
  });

  it('answers once when a stream breaks: with an error before the answer, with nothing after it', async () => {
    const broken = (text: string) =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (text) controller.enqueue(Buffer.from(text));
            else controller.error(new TypeError('terminated'));
            text = '';
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const b = start(({ message }) =>
      broken(message.id === 1 ? ': wait\n\n' : `data: ${JSON.stringify(result(2))}\n\n`),
    );
    b.write(call(1));
    await b.until(1);
    b.write(call(2));
    expect(await b.end()).toEqual([unreachable(1), result(2)]);
  });

  it('answers a request whose answer never came, or is not JSON', async () => {
    const b = start(({ message }) =>
      message.id === 1 ? new Response(null, { status: 202 }) : new Response(`<p>${SECRET}</p>`),
    );
    b.write(call(1));
    await b.until(1);
    b.write(call(2));
    expect(await b.end()).toEqual([unreachable(1), unreachable(2)]);
    expect(b.stderr()).toBe('onebrain mcp: no_answer\nonebrain mcp: bad_answer\n');
  });

  const tools = [{ name: 'search', inputSchema: { type: 'object' } }];
  const hello = {
    protocolVersion: '2025-11-25',
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: 'onebrain', version: '0.1.0' },
    instructions: 'Search it before any non-trivial task.',
  };
  /** A home where one session has already run online. */
  async function usedHome(): Promise<string> {
    const b = start(({ message }) =>
      Response.json(result(message.id, message.method === 'initialize' ? hello : { tools })),
    );
    b.write(initialize(1));
    await b.until(1);
    b.write(listTools(2));
    expect(await b.end()).toEqual([result(1, hello), result(2, { tools })]);
    return b.home;
  }

  it('answers initialize and tools/list from the copy of the last good answers', async () => {
    const home = await usedHome();
    expect(JSON.parse(readFileSync(copyFile(home), 'utf8'))).toEqual({ initialize: hello, tools });
    for (const answer of [offline, () => new Response(SECRET, { status: 502 })]) {
      const b = start(answer, home);
      b.write(initialize(1));
      await b.until(1);
      b.write(listTools(2));
      await b.until(2);
      b.write(call(3));
      expect(await b.end()).toEqual([result(1, hello), result(2, { tools }), unreachable(3)]);
    }
  });

  it('keeps the newest good answers, not the first', async () => {
    const home = await usedHome();
    const newer = {
      initialize: { ...hello, instructions: 'Read it first.' },
      tools: [...tools, { name: 'read', inputSchema: { type: 'object' } }],
    };
    const b = start(
      ({ message }) =>
        Response.json(
          result(
            message.id,
            message.method === 'initialize' ? newer.initialize : { tools: newer.tools },
          ),
        ),
      home,
    );
    b.write(initialize(1));
    await b.until(1);
    b.write(listTools(2));
    await b.end();
    expect(JSON.parse(readFileSync(copyFile(home), 'utf8'))).toEqual(newer);
  });

  it('answers from the copy in the version the harness asked for, and claims none to the server', async () => {
    const home = await usedHome();
    let answer: Answer = offline;
    const b = start((sent) => answer(sent), home);
    b.write(initialize(1, '2025-06-18'));
    expect(await b.until(1)).toEqual([result(1, { ...hello, protocolVersion: '2025-06-18' })]);
    answer = ({ message }) => Response.json(result(message.id));
    b.write(call(2));
    await b.end();
    expect(b.sent[1]?.headers.get('mcp-protocol-version')).toBeNull();
  });

  it('does not wait the whole 10 seconds for a start it has a copy for', async () => {
    const home = await usedHome();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const b = start(silent, home);
    b.write(initialize(1), listTools(2));
    await vi.waitUntil(() => b.sent.length === 2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await b.end()).toEqual([result(1, hello), result(2, { tools })]);
  });

  // DEV-35560: every session that started while the server hung waited 3 seconds for its hello and 3
  // more for its tools.
  describe('since a start got no answer', () => {
    const noted = (home: string) => join(configDir(home), 'capture-start.late.json');
    const other = [...tools, { name: 'read', inputSchema: { type: 'object' } }];
    /** A server that answers each request after `ms`, with a list that is not the copy's. */
    const after =
      (ms: number, list: unknown[] = other): Answer =>
      async (sent) => {
        await Promise.race([silent(sent), new Promise((resolve) => setTimeout(resolve, ms))]);
        const { id, method } = sent.message;
        return Response.json(result(id, method === 'initialize' ? hello : { tools: list }));
      };
    /** Waits on the faked clock until stdout holds `count` messages. */
    async function until(b: ReturnType<typeof start>, count: number) {
      for (let ms = 0; b.lines().length < count && ms < 15_000; ms += 10) {
        await vi.advanceTimersByTimeAsync(10);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(b.lines().length).toBeGreaterThanOrEqual(count);
      return b.lines();
    }
    /** What a session asks as it starts, one after the other, and how long each took in ms. */
    async function begin(b: ReturnType<typeof start>) {
      const from = performance.now();
      b.write(initialize(1));
      await until(b, 1);
      const said = performance.now();
      b.write(listTools(2));
      const all = await until(b, 2);
      const list = all.find((line) => line.id === 2)?.result as { tools: unknown[] } | undefined;
      return { hello: said - from, list: performance.now() - said, tools: list?.tools };
    }
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    });

    it('waits the 3 seconds once, and the starts after it get the copy at once', async () => {
      const home = await usedHome();
      const first = start(silent, home);
      const one = await begin(first);
      expect(one.hello).toBeGreaterThanOrEqual(3_000);
      expect(one.list).toBeLessThan(500);
      const b = start(silent, home);
      const two = await begin(b);
      expect(two.hello).toBeLessThan(500);
      expect(two.list).toBeLessThan(150); // the hello had the time already
      for (const { tools: list } of [one, two]) expect(list).toEqual(tools);
      expect(b.lines()[0]).toEqual(result(1, hello));
      // Asked all the same, each once.
      expect(b.sent.map(({ message }) => message.method)).toEqual(['initialize', 'tools/list']);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(b.lines()).toHaveLength(2);
      expect(b.stderr()).toBe('onebrain mcp: timeout\n'.repeat(2));
      await Promise.all([first.end(), b.end()]);
    });

    it('is over for a start that waits already, once another found out', async () => {
      const home = await usedHome();
      const b = start(silent, home);
      b.write(initialize(1));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(b.lines()).toEqual([]);
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const from = performance.now();
      await until(b, 1);
      expect(performance.now() - from).toBeLessThan(500);
      await b.end();
    });

    it('answers a start itself as soon as it is back, and the next ones as before', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(after(100), home);
      expect((await begin(b)).tools).toEqual(other);
      await b.end();
      expect(b.stderr()).toBe('');
      const slow = start(after(2_000), home);
      expect((await begin(slow)).hello).toBeGreaterThanOrEqual(2_000);
      await slow.end();
    });

    it('answers the list itself when it came back after the hello', async () => {
      const home = await usedHome();
      let answer: Answer = silent;
      const b = start((sent) => answer(sent), home);
      b.write(initialize(1));
      await until(b, 1);
      answer = after(100);
      b.write(listTools(2));
      expect((await until(b, 2))[1]).toEqual(result(2, { tools: other }));
      await b.end();
    });

    it('is back but slow: one start gets the copy, asks again for a list that changed, and ends the note', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(after(550), home);
      expect((await begin(b)).tools).toEqual(tools);
      const all = await until(b, 3);
      expect(all[2]).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      expect(JSON.parse(readFileSync(copyFile(home), 'utf8')).tools).toEqual(other);
      b.write(listTools(3));
      expect((await until(b, 4))[3]).toEqual(result(3, { tools: other }));
      await b.end();
      const next = start(after(550), home);
      expect((await begin(next)).hello).toBeGreaterThanOrEqual(550);
      expect(await next.end()).toHaveLength(2); // and no word of a change
    });

    it('says nothing of a list that is the same', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(after(550, tools), home);
      await begin(b);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await b.end()).toHaveLength(2);
    });

    it('leaves no tools with a session whose key the server refuses late', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(async (sent) => {
        await after(550)(sent);
        return new Response(null, { status: 401 });
      }, home);
      expect((await begin(b)).tools).toEqual(tools);
      expect((await until(b, 3))[2]).toMatchObject({ method: 'notifications/tools/list_changed' });
      b.write(listTools(3));
      expect((await until(b, 4))[3]).toEqual(result(3, { tools: [] }));
      await b.end();
    });

    it('holds no process that is asked to end', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(silent, home);
      await begin(b);
      const from = performance.now();
      await b.end();
      expect(performance.now() - from).toBeLessThan(100);
    });

    it.each<[string, (home: string) => Record<string, string>]>([
      ['where every start is to wait', () => ({ ONEBRAIN_START_WAIT: 'Always' })],
      ['with a setting it does not know', () => ({ ONEBRAIN_START_WAIT: 'maybe' })],
      ['of another server', () => ({ ONEBRAIN_URL: 'https://other.test' })],
      [
        'that is two minutes old',
        () => {
          vi.setSystemTime(Date.now() + LATE_COUNTS_MS);
          return {};
        },
      ],
      [
        'that is no note',
        (home) => {
          writeFileSync(noted(home), '{"server": "https://onebrain.test"');
          return {};
        },
      ],
    ])('waits the 3 seconds with a note %s', async (_name, how) => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(silent, home, how(home));
      expect((await begin(b)).hello).toBeGreaterThanOrEqual(3_000);
      await b.end();
    });

    it('notes nothing where every start is to wait, nor of a server that refuses', async () => {
      const home = await usedHome();
      const always = start(silent, home, { ONEBRAIN_START_WAIT: 'always' });
      const { hello: first, list } = await begin(always);
      expect(Math.min(first, list)).toBeGreaterThanOrEqual(3_000);
      await always.end();
      const refused = start(offline, home);
      await begin(refused);
      await refused.end();
      expect(existsSync(noted(home))).toBe(false);
    });

    /** What the file says of the server: that it gave no answer, that it was heard after that, or nothing. */
    const mark = (home: string) =>
      existsSync(noted(home)) ? JSON.parse(readFileSync(noted(home), 'utf8')).heard : null;
    /** A start that asks for its tools and its resources at once, `ms` for each, until both are answered. */
    async function both(home: string, ms: { tools: number; resources: number }) {
      const b = start(
        (sent) => after(sent.message.method === 'tools/list' ? ms.tools : ms.resources)(sent),
        home,
      );
      b.write(listTools(1));
      b.write({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
      await until(b, 2);
      await b.end();
    }

    it('notes no server that is slow, and answered this start something else meanwhile', async () => {
      const home = await usedHome();
      writeFileSync(copyFile(home), JSON.stringify({ initialize: hello, tools, resources: [] }));
      await both(home, { tools: 3_500, resources: 200 });
      expect(mark(home)).toBeNull();
      await both(home, { tools: 3_500, resources: 3_500 });
      expect(mark(home)).toBe(false);
    });

    it.each([
      ['notes no server that is slow, and answered another process meanwhile', 800, true],
      ['notes one that answered fast before it hung', 100, false],
    ])('%s', async (_name, ms, heard) => {
      const home = await usedHome();
      const b = start(silent, home);
      b.write(initialize(1));
      await vi.advanceTimersByTimeAsync(1_000);
      noteAnswer({ env: {}, home }, `${URL_}/v1/context`, ms);
      await until(b, 1);
      expect(mark(home)).toBe(heard);
      await b.end();
    });

    it('gives its answer on where nothing can be written, and ends the note there too', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      mkdirSync(`${noted(home)}.${process.pid}.tmp`); // a folder in the way, which stays there
      for (const ms of [100, 550]) {
        const b = start(after(ms), home);
        expect((await begin(b)).tools).toEqual(other);
        expect(b.stderr()).toBe('');
        await b.end();
        expect(mark(home)).toBeNull();
      }
    });

    /** The methods it was asked, in turn. */
    const asked = (b: ReturnType<typeof start>) => b.sent.map(({ message }) => message.method);

    it('notes no server of which only the hello is late: it answers a ping beside it', async () => {
      const home = await usedHome();
      const b = start(
        (sent) => after(sent.message.method === 'initialize' ? 3_500 : 800)(sent),
        home,
      );
      await begin(b);
      expect(asked(b)).toEqual(['initialize', 'ping', 'tools/list']);
      expect(mark(home)).toBe(true); // its answer took over 0.3 seconds, so it leaves word
      expect((await b.end()).every(({ id }) => id === 1 || id === 2)).toBe(true);
    });

    it('asks no ping of a server that answers in time, is noted, or is waited for always', async () => {
      const home = await usedHome();
      const answers = start(after(1_400), home);
      const hung = start(silent, home, { ONEBRAIN_START_WAIT: 'always' });
      for (const b of [answers, hung]) await begin(b);
      noteNoAnswer({ env: {}, home }, URL_, 0);
      const noteds = start(silent, home);
      await begin(noteds);
      await vi.advanceTimersByTimeAsync(3_000);
      for (const b of [answers, hung, noteds]) {
        expect(asked(b)).toEqual(['initialize', 'tools/list']);
        await b.end();
      }
    });

    it('asks one ping for all that wait, and only for as long as they do', async () => {
      const home = await usedHome();
      const b = start(
        (sent) => (sent.message.method === 'ping' ? silent(sent) : after(2_000)(sent)),
        home,
      );
      b.write(listTools(1));
      b.write({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
      await vi.advanceTimersByTimeAsync(1_900);
      const pings = b.sent.filter(({ message }) => message.method === 'ping');
      expect(pings.map(({ signal }) => signal.aborted)).toEqual([false]);
      await until(b, 2);
      expect(pings[0]?.signal.aborted).toBe(true);
      await b.end();
    });

    it('asks a ping for a late request that was sent after the last one was answered', async () => {
      const home = await usedHome();
      const b = start((sent) => (sent.message.method === 'ping' ? after(100) : silent)(sent), home);
      b.write(listTools(1));
      await vi.advanceTimersByTimeAsync(1_700); // its ping has its answer
      b.write({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
      await until(b, 2);
      expect(asked(b)).toEqual(['tools/list', 'ping', 'resources/list', 'ping']);
      expect(mark(home)).toBeNull();
      await b.end();
    });

    it('notes a server that answers calls and briefs, and no start', async () => {
      const home = await usedHome();
      noteBrief({ env: {}, home }, `${URL_}/v1/context`, 100);
      expect(mark(home)).toBeNull();
      const first = start(silent, home);
      await begin(first);
      for (const ms of [100, 550]) noteBrief({ env: {}, home }, `${URL_}/v1/context`, ms);
      expect(mark(home)).toBe(false);
      const next = start(silent, home);
      expect((await begin(next)).hello).toBeLessThan(500);
      await Promise.all([first.end(), next.end()]);
    });

    it('notes no server that answered another request of this process meanwhile', async () => {
      const home = await usedHome();
      const b = start(
        (sent) => (sent.message.method === 'tools/call' ? after(100)(sent) : silent(sent)),
        home,
      );
      b.write(listTools(1));
      await vi.advanceTimersByTimeAsync(2_000);
      b.write(call(2, 'read'));
      await until(b, 2);
      expect(mark(home)).toBeNull();
      await b.end();
    });

    it('notes a server whatever was heard from another one', async () => {
      const home = await usedHome();
      const b = start(silent, home);
      b.write(initialize(1));
      await vi.advanceTimersByTimeAsync(1_000);
      noteAnswer({ env: {}, home }, 'https://other.test/mcp', 800);
      await until(b, 1);
      const { server, heard } = JSON.parse(readFileSync(noted(home), 'utf8'));
      expect({ server, heard }).toEqual({ server: URL_, heard: false });
      await b.end();
    });

    it('leaves no file behind where a folder is in the place of the note', async () => {
      const home = await usedHome();
      mkdirSync(noted(home));
      for (const answer of [silent, after(550)]) {
        const b = start(answer, home);
        await begin(b);
        await b.end();
      }
      expect(readdirSync(configDir(home)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('goes on with a call whose stream says something just as its time ends', async () => {
      const home = await usedHome();
      let stream: ReadableStreamDefaultController | undefined;
      const say = (message: unknown) =>
        stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
      const b = start(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        home,
      );
      b.write(call(1, 'read'));
      await vi.advanceTimersByTimeAsync(54_990);
      setImmediate(() => say({ jsonrpc: '2.0', method: 'notifications/progress' }));
      vi.advanceTimersByTime(10);
      await until(b, 1);
      await vi.advanceTimersByTimeAsync(1_000);
      say(result(1, { content: [] }));
      stream?.close();
      expect((await until(b, 2))[1]).toEqual(result(1, { content: [] }));
      await b.end();
    });

    it('is not noted again by what was asked before it came back', async () => {
      const home = await usedHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const hung = start(silent, home);
      await begin(hung);
      await vi.advanceTimersByTimeAsync(1_000);
      const b = start(after(100), home);
      await begin(b);
      expect(mark(home)).toBe(true);
      await vi.advanceTimersByTimeAsync(3_000); // the first one's requests run out of time
      expect(mark(home)).toBe(true);
      const next = start(after(550), home);
      expect((await begin(next)).tools).toEqual(other);
      // A server that hangs anew is noted as before.
      const again = start(silent, home);
      expect((await begin(again)).hello).toBeGreaterThanOrEqual(3_000);
      expect(mark(home)).toBe(false);
      await Promise.all([hung, b, next, again].map((each) => each.end()));
    });

    it('is not noted by a process that was stopped: it reads the answer that waits first', async () => {
      const home = await usedHome();
      let arrive = () => {};
      const b = start(
        (sent) =>
          sent.message.id !== 1
            ? silent(sent)
            : new Promise((resolve) => {
                arrive = () => resolve(Response.json(result(1, { tools: other })));
              }),
        home,
      );
      b.write(listTools(1));
      await vi.advanceTimersByTimeAsync(2_990);
      setImmediate(() => arrive()); // read from the connection after the timers, as Node does
      vi.advanceTimersByTime(10);
      expect((await until(b, 1))[0]).toEqual(result(1, { tools: other })); // not the copy's
      expect(mark(home)).not.toBe(false);
      await b.end();
      rmSync(noted(home), { force: true });
      // Stopped before its request had left: no answer waits.
      const c = start(silent, home);
      c.write(listTools(1));
      await vi.advanceTimersByTimeAsync(1_000);
      const now = performance.now.bind(performance);
      const stopped = vi.spyOn(performance, 'now').mockImplementation(() => now() + 1_500);
      await until(c, 1);
      stopped.mockRestore();
      expect(mark(home)).toBeNull();
      await c.end();
    });

    it('waits as before for what it has no copy of', async () => {
      const home = newHome();
      noteNoAnswer({ env: {}, home }, URL_, 3_000);
      const b = start(silent, home);
      expect((await begin(b)).hello).toBeGreaterThanOrEqual(10_000);
      await b.end();
    });

    // Claude Code 2.1.358 gives a headless run no turn before it has these, and asks four times for a
    // list that failed: 42 seconds of the 48 that a real start took while the server hung.
    describe('what Claude Code asks beside its hello and its tools', () => {
      const resources = [{ uri: 'onebrain://brief', name: 'brief' }];
      const listResources = (id: number) => ({ jsonrpc: '2.0', id, method: 'resources/list' });
      const discover = { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: {} } };
      const all: Answer = ({ message: { id, method } }) =>
        Response.json(
          result(
            id,
            method === 'initialize' ? hello : method === 'tools/list' ? { tools } : { resources },
          ),
        );
      const ask = async (b: ReturnType<typeof start>, message: { id: number }, count: number) => {
        const from = performance.now();
        b.write(message);
        const lines = await until(b, count);
        return { ms: performance.now() - from, answer: lines[count - 1] };
      };

      it('has its resources from the copy: at once when noted or refused, else after 3 seconds', async () => {
        const home = await usedHome();
        const online = start(all, home);
        await ask(online, listResources(1), 1);
        await online.end();
        expect(JSON.parse(readFileSync(copyFile(home), 'utf8'))).toEqual({
          initialize: hello,
          tools,
          resources,
        });
        const answer = result(1, { resources });
        const refused = start(offline, home);
        const one = await ask(refused, listResources(1), 1);
        await refused.end();
        const first = start(silent, home);
        const two = await ask(first, listResources(1), 1);
        await first.end();
        const next = start(silent, home);
        const three = await ask(next, listResources(1), 1);
        await next.end();
        expect([one, two, three].map((each) => each.answer)).toEqual([answer, answer, answer]);
        expect(one.ms).toBeLessThan(100);
        expect(two.ms).toBeGreaterThanOrEqual(3_000);
        expect(three.ms).toBeLessThan(500);
      });

      it('has no resources, and no reason to ask again, from a copy without them', async () => {
        const b = start(offline, await usedHome());
        b.write(listResources(1));
        expect(await until(b, 1)).toEqual([result(1, { resources: [] })]);
        await b.end();
        const gone = start(() => new Response(null, { status: 401 }), await usedHome());
        gone.write(listResources(1));
        expect(await until(gone, 1)).toEqual([result(1, { resources: [] })]);
        await gone.end();
      });

      it('waits for both as for any other request where every start is to wait', async () => {
        const home = await usedHome();
        writeFileSync(copyFile(home), JSON.stringify({ initialize: hello, tools, resources }));
        for (const message of [discover, listResources(1)]) {
          const b = start(silent, home, { ONEBRAIN_START_WAIT: 'always' });
          const { ms, answer } = await ask(b, message, 1);
          expect(answer).toEqual(unreachable(1));
          expect(ms).toBeGreaterThanOrEqual(10_000);
          await b.end();
        }
      });

      it('hears that nobody answers its first question, and has its hello from the copy then', async () => {
        const home = await usedHome();
        const first = start(silent, home);
        const waited = await ask(first, discover, 1);
        expect(waited.answer).toEqual(unreachable(1));
        expect(waited.ms).toBeGreaterThanOrEqual(3_000);
        expect((await ask(first, initialize(2), 2)).ms).toBeLessThan(500);
        await first.end();
        const b = start(silent, home);
        const { ms, answer } = await ask(b, discover, 1);
        expect(answer).toEqual(unreachable(1));
        expect(ms).toBeLessThan(500);
        const said = await ask(b, initialize(2), 2);
        expect(said.answer).toEqual(result(2, hello));
        expect(said.ms).toBeLessThan(150);
        await b.end();
      });
    });

    it('blames no server for a slow sign-in', async () => {
      const { home } = await saved(30_000);
      mkdirSync(configDir(home), { recursive: true });
      writeFileSync(copyFile(home), JSON.stringify({ initialize: hello, tools }));
      const issuer = fakeFetch(rotatingIssuer({ delayMs: 2_000 }).routes);
      const b = start(silent, home, noKey, issuer);
      b.write(initialize(1));
      await until(b, 1);
      expect(b.sent).toHaveLength(1);
      await b.end();
      expect(existsSync(noted(home))).toBe(false);
    });
  });

  it.each([
    ['no copy', null],
    ['a broken copy', '{"tools": "x", "initialize"'],
    ['a copy of another shape', '{"tools": "x", "initialize": []}'],
  ])('still answers both with %s: no tools', async (_name, text) => {
    const home = newHome();
    if (text !== null) {
      mkdirSync(configDir(home), { recursive: true });
      writeFileSync(copyFile(home), text);
    }
    const b = start(offline, home);
    b.write(initialize(1, '2025-06-18'));
    await b.until(1);
    b.write(listTools(2));
    expect(await b.end()).toEqual([
      result(1, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'onebrain', version: '0' },
      }),
      result(2, { tools: [] }),
    ]);
  });

  it('keeps no copy of an answer that is an error, and works when it cannot write one', async () => {
    const error = { code: -32602, message: SECRET };
    const refused = start(({ message }) =>
      Response.json({ jsonrpc: '2.0', id: message.id, error }),
    );
    refused.write(listTools(1));
    expect(await refused.end()).toEqual([{ jsonrpc: '2.0', id: 1, error }]);
    expect(() => readFileSync(copyFile(refused.home))).toThrow('ENOENT');

    const home = newHome();
    writeFileSync(join(home, '.config'), 'a file where the folder should be');
    const b = start(({ message }) => Response.json(result(message.id, { tools })), home);
    b.write(listTools(1));
    expect(await b.end()).toEqual([result(1, { tools })]);
    expect(b.stderr()).toMatch(/^onebrain mcp: copy_not_saved \(E[A-Z]+\)\n$/);
  });
});

describe('when the machine is not connected any more', () => {
  // DEV-35730: it read "Ask the person to run: onebrain connect", which every session of a revoked
  // key passed on to its person as a task. `onebrain status` tells the person.
  const QUIET =
    'One Brain is not connected on this machine, so this call did nothing. Go on without it.';
  const disconnected = (id: unknown) => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32603, message: QUIET },
  });
  /** The hello of a server that is there, and a list with no tool in it. */
  const hello = (id: unknown) =>
    result(id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'onebrain', version: '0' },
    });
  const noTools = (id: unknown) => result(id, { tools: [] });
  const forAPerson = /onebrain connect|\bask\b|person|your user|tell/i;

  it.each([401, 403])('a %i gives the agent no tool and no task for a person', async (status) => {
    const home = newHome();
    // What it listed while it was connected: the agent gets none of these now.
    mkdirSync(dirname(copyFile(home)), { recursive: true });
    writeFileSync(copyFile(home), JSON.stringify({ tools: [{ name: 'search' }] }));
    const b = start(
      () => Response.json({ error: { code: 'x', message: SECRET } }, { status }),
      home,
    );
    b.write(call(1));
    await b.until(1);
    b.write(initialize(2));
    await b.until(2);
    b.write(listTools(3));
    expect(await b.end()).toEqual([disconnected(1), hello(2), noTools(3)]);
    expect(b.sent).toHaveLength(3); // a key is not renewed, so nothing is sent again
    expect(b.raw() + b.stderr()).not.toContain(SECRET);
    expect(b.raw()).not.toMatch(forAPerson);
    // The person's side: one line each in the log of the MCP server.
    expect(b.stderr()).toBe(`onebrain mcp: http_${status}\n`.repeat(3));
  });

  it('gives it a hello with tools alone: not the instructions it had while it was connected', async () => {
    const home = newHome();
    mkdirSync(dirname(copyFile(home)), { recursive: true });
    const was = {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'onebrain', version: '1.2.3' },
      instructions: 'Search it before any non-trivial task. Save what is worth keeping.',
    };
    writeFileSync(copyFile(home), JSON.stringify({ initialize: was, tools: [{ name: 'search' }] }));
    const b = start(() => new Response('', { status: 401 }), home);
    b.write(initialize(1));
    expect(await b.end()).toEqual([
      result(1, {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'onebrain', version: '1.2.3' },
      }),
    ]);
  });

  const only =
    (...good: string[]): Answer =>
    ({ message, headers }) =>
      good.includes(headers.get('authorization') ?? '')
        ? Response.json(result(message.id))
        : Response.json({ error: { code: 'unauthorized', message: SECRET } }, { status: 401 });

  it('renews a saved login the server refuses before its time, and sends the call again', async () => {
    const { home } = await saved(3_600_000); // still good by this machine's clock
    const issuer = rotatingIssuer();
    const b = start(only('Bearer at-2'), home, noKey, fakeFetch(issuer.routes));
    b.write(call(1), call(2)); // both refused at once: one renewal serves both
    expect((await b.until(2)).map((line) => line.id).sort()).toEqual([1, 2]);
    b.write(call(3));
    expect((await b.end()).every((line) => line.error === undefined)).toBe(true);
    expect(issuer.refreshes()).toBe(1);
    expect(b.stderr()).toBe('');
  });

  it('says so when the renewed login is refused too, without renewing it for every call', async () => {
    const { home, store } = await saved(3_600_000);
    const issuer = rotatingIssuer();
    const b = start(only('Bearer at-9'), home, noKey, fakeFetch(issuer.routes));
    b.write(call(1));
    expect(await b.until(1)).toEqual([disconnected(1)]);
    b.write(call(2));
    expect((await b.until(2))[1]).toEqual(disconnected(2));
    expect(issuer.refreshes()).toBe(1);
    await store.save(login('at-9', 3_600_000)); // the person signed in again
    b.write(call(3));
    expect((await b.end())[2]).toEqual(result(3));
  });

  it('says so when the issuer refuses to renew it, and that it is not reachable when it is down', async () => {
    const refusing = fakeFetch(rotatingIssuer({ first: 'another' }).routes);
    const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    for (const [issuer, answer] of [
      [refusing, disconnected(1)],
      [down, unreachable(1)],
    ] as const) {
      const { home } = await saved(3_600_000);
      const b = start(only(), home, noKey, issuer);
      b.write(call(1));
      expect(await b.end()).toEqual([answer]);
      expect(b.sent).toHaveLength(1);
    }
  });

  it('signs in with the key of a connected machine alone, and says so when it is refused', async () => {
    const home = newHome();
    saveDevice(home, device);
    const b = start(only('Bearer ob_device'), home, { ...noKey, ONEBRAIN_URL: '' });
    b.write(call(1));
    expect(await b.end()).toEqual([result(1)]);
    expect(b.sent.map((one) => one.url)).toEqual([`${URL_}/mcp`]);

    const refused = start(only(), home, { ...noKey, ONEBRAIN_URL: '' });
    refused.write(call(1));
    expect(await refused.end()).toEqual([disconnected(1)]);
    expect(refused.sent).toHaveLength(1); // a key is not renewed, so it is not sent again
  });

  it('says so when nobody is signed in, and sends nothing', async () => {
    const b = start(offline, newHome(), { ONEBRAIN_API_KEY: '' });
    b.write(call(1));
    expect(await b.end()).toEqual([disconnected(1)]);
    expect(b.sent).toEqual([]);
    expect(b.stderr()).toBe('onebrain mcp: signed_out\n');
  });

  it('a session that starts with nobody signed in has a server with no tools, and reads nothing of it', async () => {
    const b = start(offline, newHome(), { ONEBRAIN_API_KEY: '' });
    b.write(initialize(1), listTools(2));
    expect(await b.end()).toEqual([hello(1), noTools(2)]);
    expect(b.sent).toEqual([]);
    expect(b.raw()).not.toMatch(forAPerson);
    expect(b.stderr()).toBe('onebrain mcp: signed_out\n'.repeat(2));
  });

  it('leaves no mail folder for such a session, so no hook tells it that others can write to it', async () => {
    const { home, dir } = messagesHome();
    makeMail(home, 'claude-code'); // messages were on here, and the hooks are there
    const b = start(offline, home, { ONEBRAIN_API_KEY: '', CLAUDE_CODE_SESSION_ID: 's-1' });
    b.write(initialize(1));
    await b.until(1);
    expect(existsSync(dir)).toBe(false);
    await b.end();
  });

  it('takes away the folder its start hook made, so the hooks after it do no work there', async () => {
    const { home, dir } = messagesHome();
    makeMail(home, 'claude-code');
    // The start hook saw this `onebrain mcp` start, and noted that it gave the start words.
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'told'), '\n');
    const b = start(offline, home, { ONEBRAIN_API_KEY: '', CLAUDE_CODE_SESSION_ID: 's-1' });
    b.write(initialize(1));
    await b.until(1);
    expect(existsSync(dir)).toBe(false);
    await b.end();
  });

  it('leaves a folder that holds more as it is, so its next prompt brings no start words', async () => {
    const { home, dir } = messagesHome();
    makeMail(home, 'claude-code');
    // A session that went on while the machine was connected: its key was revoked since.
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'told'), '\n');
    writeFileSync(join(dir, 'task'), 'Fix the due dates\n');
    const b = start(offline, home, { ONEBRAIN_API_KEY: '', CLAUDE_CODE_SESSION_ID: 's-1' });
    b.write(initialize(1));
    await b.until(1);
    expect(readdirSync(dir).sort()).toEqual(['task', 'told']);
    await b.end();
  });

  it('names the status of any other refusal', async () => {
    const b = start(() => new Response(SECRET, { status: 413 }));
    b.write(call(1));
    expect(await b.end()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32603, message: 'One Brain refused the request (HTTP 413)' },
      },
    ]);
  });
});

describe('when stdin closes', () => {
  it('writes the answer still under way, then ends', async () => {
    const slow = gate();
    const b = start(async ({ message }) => {
      await slow.promise;
      return Response.json(result(message.id));
    });
    b.stdin.end(JSON.stringify(call(1))); // the last line may have no line end
    await vi.waitUntil(() => b.sent.length === 1);
    let ended = false;
    void b.done.then(() => {
      ended = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toBe(false);
    slow.resolve();
    await b.done;
    expect(b.lines()).toEqual([result(1)]);
  });

  it('gives up on it after 5 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const b = start(silent);
    b.write(call(1));
    await vi.waitUntil(() => b.sent.length === 1);
    let ended = false;
    void b.done.then(() => {
      ended = true;
    });
    b.stdin.end();
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await b.done;
    expect(b.lines()).toEqual([late(1)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // In a real process: a refresh nobody waits for any more kept Node running for 10 to 15 seconds
  // after the last answer.
  it('ends the process then, whatever holds up its sign-in', async () => {
    const hanging = await serveFake({
      'GET /.well-known/openid-configuration': () => new Promise(() => {}),
    });
    const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const run = async (locked: boolean) => {
      const { home, env } = await saved(30_000, hanging.url);
      if (locked)
        writeFileSync(
          join(configDir(home), 'refresh.lock'),
          JSON.stringify({ pid: 1, at: new Date().toISOString() }),
        );
      const child = spawn(process.execPath, [cli, 'mcp'], {
        env: { ...process.env, ...env, ...noKey, ONEBRAIN_TOKEN: '' },
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      let out = '';
      let answeredAt = 0;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
        answeredAt = Date.now();
      });
      const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
      child.stdin.end(`${JSON.stringify(call(1))}\n`);
      const code = await closed;
      return { code, answer: JSON.parse(out), after: Date.now() - answeredAt };
    };
    try {
      for (const { code, answer, after } of await Promise.all([run(false), run(true)])) {
        expect(code).toBe(0);
        expect(answer).toEqual(unreachable(1));
        expect(after).toBeLessThan(4_000);
      }
    } finally {
      await hanging.stop();
    }
  }, 60_000);
});

describe('messages', () => {
  let server: MessagesServer;
  let home: string;
  let dir: string;
  beforeEach(async () => {
    server = await messagesServer();
    ({ home, dir } = messagesHome());
  });
  afterEach(() => server.stop());

  const hello = (name: string) => ({
    ...initialize(1),
    params: { ...initialize(1).params, clientInfo: { name, version: '0' } },
  });
  const message = (id: number, args: Record<string, unknown>) => ({
    ...call(id, 'message'),
    params: { name: 'message', arguments: { to: 'p3xq', text: SECRET, ...args } },
  });
  /** The same as Claude Code sends it, with the id its hooks got for this call before. */
  const hooked = (id: number, toolUse: string, args: Record<string, unknown> = {}) => {
    const { params, ...one } = message(id, args);
    return { ...one, params: { ...params, _meta: { 'claudecode/toolUseId': toolUse } } };
  };
  /** What the PreToolUse hook leaves of a sub-agent's call. */
  const calls = (toolUse: string, agent: string) =>
    writeFileSync(join(dirname(dir), `.call-${toolUse}`), agent);
  const card = (agents: Record<string, string>) =>
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents });
  /** `onebrain mcp` in this process, in a session of Claude Code. Null: it does not say hello. */
  function connect(
    client: string | null = 'claude-code',
    more: Partial<Parameters<typeof bridge>[0]> = {},
  ) {
    const stdin = new PassThrough();
    const answers: Message[] = [];
    let err = '';
    const done = bridge({
      input: stdin,
      stdout: (text) => {
        answers.push(JSON.parse(text));
      },
      stderr: (text) => {
        err += text;
      },
      env: server.env(home),
      home,
      cwd: home,
      ...more,
    });
    const write = (one: object) => stdin.write(`${JSON.stringify(one)}\n`);
    if (client !== null) write(hello(client));
    return {
      write,
      answers,
      stderr: () => err,
      until: (id: number) =>
        vi.waitUntil(() => answers.find((answer) => answer.id === id), { timeout: 5_000 }),
      end: async () => {
        stdin.end();
        await done;
      },
    };
  }
  /** The arguments the server got, by the id of the call. */
  const got = (id: number) =>
    server
      .bodies('POST /mcp')
      .filter((body) => body.id === id)
      .map((body) => (body.params as { arguments: unknown }).arguments);

  // DEV-37310: the session asked who else is at work before it took its address, and a message sent
  // within that answer's 10 seconds waited 2 of them and went out without a sender. The server
  // refused it as from a client that is not connected, or took it for one from its key's fixed address.
  it.each([
    ['after 5 seconds', 5_000],
    ['never', Number.POSITIVE_INFINITY],
  ])(
    'gives a message its address while the answer to who else is at work comes %s',
    async (_, after) => {
      server.atWorkAfter(after);
      const b = connect();
      b.write(message(2, {}));
      await b.until(2);
      expect(got(2)).toEqual([{ to: 'p3xq', text: SECRET, from: 'k7f2' }]);
      // Asked before that message, and not answered yet.
      const asked = server
        .bodies('POST /mcp')
        .map((body) => (body.params as { arguments?: unknown } | undefined)?.arguments);
      expect(asked.filter((args) => args !== undefined)).toEqual([
        { at_work: true, from: 'k7f2' },
        { to: 'p3xq', text: SECRET, from: 'k7f2' },
      ]);
      await b.end();
      expect(b.stderr()).toBe('');
    },
  );

  it('gives a message the address of its session, also one sent before there is one', async () => {
    const b = connect();
    b.write(message(2, {}));
    await b.until(2);
    b.write(call(4));
    await b.until(4);
    await b.end();
    expect(got(2)).toEqual([{ to: 'p3xq', text: SECRET, from: 'k7f2' }]);
    expect(got(4)).toEqual([{ query: SECRET }]);
    expect(b.stderr()).toBe('');
    expect(server.bodies('PUT agent-sessions').at(-1)).toMatchObject({ state: 'ended' });
  });

  // DEV-35730: the tool offered `take` to a session whose hooks hand it every message, and the
  // server then refused it there.
  describe('the tool in the list', () => {
    type Listed = { result: { tools: { inputSchema: { properties: object } }[] } };
    const offered = (answer: unknown) =>
      Object.keys((answer as Listed).result.tools[0]?.inputSchema.properties ?? {});
    const copy = () =>
      JSON.parse(readFileSync(join(home, '.config/onebrain/mcp-tools.json'), 'utf8'));

    it('has no take beside the hooks, from the server and from the copy while it is down', async () => {
      const b = connect();
      b.write(listTools(2));
      expect(offered(await b.until(2))).toEqual(['to', 'text', 'needs_reply']);
      await b.end();
      // The copy is the server's own list: a client without the hooks reads it too.
      expect(offered({ result: copy() })).toEqual(['take', 'to', 'text', 'needs_reply']);
      await server.stop();
      const down = connect();
      down.write(listTools(3));
      expect(offered(await down.until(3))).toEqual(['to', 'text', 'needs_reply']);
      await down.end();
      await server.start();
    });

    it('has none in the copy of a start that does not wait for a server that hangs, and gets its line', async () => {
      const b = connect();
      b.write(listTools(2));
      await b.until(2);
      await b.end();
      const env = server.env(home);
      noteNoAnswer({ env: {}, home }, env.ONEBRAIN_URL as string, 3_000);
      const before = server.bodies('PUT agent-sessions').length;
      const hangs = ((input: string, init: RequestInit) =>
        String(input).endsWith('/mcp')
          ? new Promise((_, reject) => {
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })
          : fetch(input, init)) as typeof fetch;
      const next = connect('claude-code', { fetch: hangs });
      const from = performance.now();
      next.write(listTools(3));
      expect(offered(await next.until(3))).toEqual(['to', 'text', 'needs_reply']);
      expect(performance.now() - from).toBeLessThan(2_000);
      await vi.waitUntil(() => server.bodies('PUT agent-sessions').length > before);
      await next.end();
    });

    it('keeps take where no hook shows a message: only a call brings them there', async () => {
      ({ home, dir } = messagesHome(false));
      const b = connect();
      b.write(listTools(2));
      expect(offered(await b.until(2))).toEqual(['take', 'to', 'text', 'needs_reply']);
      await b.end();
    });
  });

  it('gives a file among the words of find its repository, and leaves every other word', async () => {
    // DEV-35730: the server finds who changed a file by its repository and its whole path.
    const { root } = repository('main', 'git@github.com:Acme/Shop.git');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/billing.ts'), '');
    const find = (id: number, words: string) => ({
      ...call(id, 'message'),
      params: { name: 'message', arguments: { find: words } },
    });
    const b = connect('claude-code', { cwd: root });
    b.write(find(2, `due src/billing.ts ${join(root, 'src/billing.ts')} src/none.ts`));
    await b.until(2);
    b.write(message(3, { text: 'Who has src/billing.ts?' }));
    await b.until(3);
    await b.end();
    expect(got(2)).toEqual([
      { find: 'due acme/shop:src/billing.ts acme/shop:src/billing.ts src/none.ts', from: 'k7f2' },
    ]);
    expect(got(3)).toEqual([{ to: 'p3xq', text: 'Who has src/billing.ts?', from: 'k7f2' }]);
  });

  it('never takes a sender from the model, but for a sub-agent of the session', async () => {
    const b = connect();
    // Its orchestrator, another session, and what is no address of a sub-agent of k7f2.
    const others = ['p3xq', 'zzzz', 'p3xq.1', 'k7f2.0', 'k7f2.1.2', 'k7f22.1', 'k7f2.', '', 7];
    for (const [i, from] of others.entries()) b.write(message(10 + i, { from }));
    for (const [i, from] of ['k7f2', 'k7f2.1', 'k7f2.12'].entries()) {
      b.write(message(30 + i, { from }));
    }
    for (const id of [...others.keys()].map((i) => 10 + i).concat(30, 31, 32)) await b.until(id);
    await b.end();
    const from = (id: number) => (got(id) as { from?: unknown }[]).map((args) => args.from);
    for (const i of others.keys()) expect(from(10 + i), String(others[i])).toEqual(['k7f2']);
    expect([30, 31, 32].map(from)).toEqual([['k7f2'], ['k7f2.1'], ['k7f2.12']]);
  });

  describe('with the id of the call', () => {
    /** Up, with the first sub-agent registered. */
    const session = async (more?: Parameters<typeof connect>[1]) => {
      const b = connect('claude-code', more);
      b.write(listTools(1_000));
      await server.open();
      card({ 'a-1': 'k7f2.1' });
      return b;
    };
    const from = (id: number) => (got(id) as { from?: unknown }[]).map((args) => args.from);

    it('sends a sub-agent’s message as the sub-agent’s, whatever the model wrote', async () => {
      const b = await session();
      const given = [undefined, 'k7f2', 'k7f2.2', 'p3xq'];
      for (const [i, one] of given.entries()) {
        calls(`toolu_${i}`, 'a-1');
        b.write(hooked(10 + i, `toolu_${i}`, one === undefined ? {} : { from: one }));
        // Without a file it is the session's own.
        b.write(hooked(20 + i, `toolu_9${i}`, { from: one ?? 'k7f2.1' }));
      }
      for (const i of given.keys()) for (const id of [10 + i, 20 + i]) await b.until(id);
      await b.end();
      for (const i of given.keys()) {
        expect([from(10 + i), from(20 + i)], String(given[i])).toEqual([['k7f2.1'], ['k7f2']]);
      }
      expect(readdirSync(dirname(dir)).filter((name) => name.startsWith('.call-'))).toEqual([]);
    });

    it('waits for the address of one that has just started, and holds up nobody else', async () => {
      const b = await session();
      calls('toolu_1', 'a-2');
      const start = Date.now();
      b.write(hooked(2, 'toolu_1'));
      b.write(hooked(3, 'toolu_2'));
      await b.until(3);
      expect(got(2)).toEqual([]);
      setTimeout(() => card({ 'a-1': 'k7f2.1', 'a-2': 'k7f2.2' }), 300);
      await b.until(2);
      expect(Date.now() - start).toBeGreaterThanOrEqual(300);
      await b.end();
      expect([from(2), from(3)]).toEqual([['k7f2.2'], ['k7f2']]);
    });

    it('sends without a sender for one that gets no address, and never as its session', async () => {
      const b = await session();
      calls('toolu_1', 'a-9');
      const start = Date.now();
      b.write(hooked(2, 'toolu_1', { from: 'k7f2' }));
      await b.until(2);
      expect(Date.now() - start).toBeGreaterThanOrEqual(1_900);
      await b.end();
      expect(got(2)).toEqual([{ to: 'p3xq', text: SECRET }]);
    });

    it('notes a sub-agent’s question as its own', async () => {
      const b = await session();
      calls('toolu_1', 'a-1');
      b.write(hooked(2, 'toolu_1', { needs_reply: true }));
      await b.until(2);
      expect([askedOf(dir), askedOf(dir, 'a-1')]).toEqual([[], ['4hzk p3xq']]);
      b.write(hooked(3, 'toolu_2', { needs_reply: true }));
      await b.until(3);
      expect(askedOf(dir)).toEqual(['4hzk p3xq']);
      await b.end();
    });

    it('masks the secrets in a sub-agent’s text too', async () => {
      const b = await session();
      calls('toolu_1', 'a-1');
      b.write(hooked(2, 'toolu_1', { text: `Use this token: ${token}` }));
      await b.until(2);
      await b.end();
      expect(got(2)).toEqual([
        { to: 'p3xq', text: 'Use this token: [redacted:secret]', from: 'k7f2.1' },
      ]);
      expect(said(b, 2)[1]).toBe('1 secret in your text was masked before it was sent.');
    });

    it('keeps the sender when a call is sent again with a renewed login', async () => {
      const { ONEBRAIN_URL: url = '', ...env } = server.env(home);
      const signedIn = { ...env, ONEBRAIN_URL: url, ONEBRAIN_API_KEY: '', PATH: '' };
      const store = createCredentialStore({ home, env: signedIn });
      await store.save({ ...login('at-1', 3_600_000), url });
      const issuer = fakeFetch(rotatingIssuer().routes);
      const refused: unknown[] = [];
      const b = await session({
        env: signedIn,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const to = String(input instanceof Request ? input.url : input);
          if (new URL(to).origin === ISSUER) return issuer(input, init);
          if (to.endsWith('/mcp') && String(init?.body).includes('tools/call') && !refused.length) {
            const asked = JSON.parse(String(init?.body)).params.arguments;
            // Not the line's own question who else is at work.
            if (asked.at_work === undefined) {
              refused.push(asked.from);
              return new Response(null, { status: 401 });
            }
          }
          return fetch(input, init);
        }) as typeof fetch,
      });
      calls('toolu_1', 'a-1');
      b.write(hooked(2, 'toolu_1'));
      await b.until(2);
      await b.end();
      expect([refused, from(2)]).toEqual([['k7f2.1'], ['k7f2.1']]);
    });
  });

  // Built at run time: never a key-shaped literal in a file.
  const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
  const password = ['Xk29', 'sLqP7'].join('');
  /** The texts of the tool's answer to a call. */
  const said = (b: ReturnType<typeof connect>, id: number) =>
    (
      (b.answers.find((one) => one.id === id)?.result ?? { content: [] }) as {
        content: { text: string }[];
      }
    ).content.map(({ text }) => text);

  it('masks the secrets of a text before it leaves the machine, and says how many', async () => {
    const b = connect();
    b.write(message(2, { text: `Use this token: ${token}. The field is dueAt.` }));
    const url = `postgres://app:${password}@db1.acme.com:5432/shop`;
    b.write(message(3, { text: `${url} and ${token}`, needs_reply: true }));
    for (const id of [2, 3]) await b.until(id);
    await b.end();
    const texts = [2, 3].flatMap((id) => (got(id) as { text: string }[]).map(({ text }) => text));
    expect(texts).toEqual([
      expect.stringMatching(/^Use this token: \[redacted:secret\]\.? ?The field is dueAt\.$/),
      'postgres://app:[redacted:secret]@db1.acme.com:5432/shop and [redacted:secret]',
    ]);
    expect(JSON.stringify(server.calls)).not.toContain(token);
    expect(JSON.stringify(server.calls)).not.toContain(password);
    expect(said(b, 2)).toEqual([
      '{"sent":"p3xq"}',
      '1 secret in your text was masked before it was sent.',
    ]);
    expect(said(b, 3)).toEqual([
      '{"asked":"p3xq","id":"4hzk"}',
      '2 secrets in your text were masked before it was sent.',
    ]);
  });

  it('sends ordinary text as it was written, and says nothing', async () => {
    const b = connect();
    const texts = [
      'Is the inbox dana@acme.com paused?',
      'Clone git@github.com:acme/shop.git, then ssh deploy@db1.acme.com',
      'Call +44 20 7946 0958 or (415) 555-0132',
      `Pin postgres@sha256:${'b513d6e1a2c94f70'.repeat(4)}`,
    ];
    for (const [i, text] of texts.entries()) b.write(message(20 + i, { text }));
    for (const i of texts.keys()) await b.until(20 + i);
    await b.end();
    for (const [i, text] of texts.entries()) {
      expect(got(20 + i)).toMatchObject([{ text }]);
      expect(said(b, 20 + i)).toEqual(['{"sent":"p3xq"}']);
    }
  });

  it('does not say that a refused text was sent', async () => {
    server.answerWith({ content: [{ type: 'text', text: 'No such agent' }], isError: true });
    const b = connect();
    b.write(message(2, { text: `Use this token: ${token}` }));
    await b.until(2);
    await b.end();
    expect(said(b, 2)).toEqual(['No such agent']);
    expect(JSON.stringify(server.calls)).not.toContain(token);
  });

  it('opens the line when the client has its tools, and has the folder ready before', async () => {
    mkdirSync(dirname(dir), { recursive: true }); // messages were on before
    server.hold('/mcp');
    const b = connect();
    b.write(listTools(2));
    await vi.waitUntil(() => server.count('POST /mcp') === 2);
    expect(existsSync(dir)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.count('PUT agent-sessions')).toBe(0);
    server.hold('');
    b.write(listTools(3));
    await b.until(3);
    await server.open();
    await b.end();
    expect(existsSync(dir)).toBe(true);
  });

  it('leaves no folder behind where messages are off', async () => {
    mkdirSync(dirname(dir), { recursive: true });
    server.refuse(404, 'agent-sessions');
    const b = connect();
    b.write(listTools(2));
    await b.until(2);
    await vi.waitUntil(() => server.count('PUT agent-sessions') === 1);
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    await b.end();
    expect(b.stderr()).toBe('');
  });

  it('notes a question before the agent hears that it was sent', async () => {
    const b = connect();
    b.write(message(2, {}));
    await b.until(2);
    expect(existsSync(join(dir, 'asked'))).toBe(false);
    b.write(message(3, { needs_reply: true }));
    await b.until(3);
    expect(askedOf(dir)).toEqual(['4hzk p3xq']);
    await b.end();
  });

  // DEV-33730. Claude Code is the parent of `onebrain mcp`, and here of this process.
  it.skipIf(process.platform === 'win32')(
    'gives a message the same address after a /clear, and notes its question for the hooks of now',
    async () => {
      const b = connect();
      b.write(message(2, {}));
      await b.until(2);
      await server.open();
      await goOnAs(home, 's-1', 's-2');
      b.write(message(3, { needs_reply: true }));
      await b.until(3);
      expect([2, 3].map((id) => (got(id) as { from: string }[])[0]?.from)).toEqual([
        'k7f2',
        'k7f2',
      ]);
      expect(askedOf(join(dirname(dir), 's-2'))).toEqual(['4hzk p3xq']);
      await b.end();
      expect(readdirSync(dirname(dir))).toEqual(['s-2']);
      expect(server.count('GET agent-messages/line')).toBe(1);
      expect(b.stderr()).toBe('');
    },
  );

  // The hooks have the new id from the /clear on. The folder has it once their own hook ran.
  it.skipIf(process.platform === 'win32')(
    'sends as the sub-agent that runs on over a /clear, before the folder moved and after',
    async () => {
      const b = connect();
      b.write(message(2, {}));
      await b.until(2);
      await server.open();
      card({ 'a-1': 'k7f2.1' });
      const claude = { pid: process.ppid };
      const about = { claude, session: 's-2', agent: 'a-1' };
      const hook = async (toolUse: string) =>
        startHook(home, 'PreToolUse', {
          ...about,
          input: { tool_name: 'mcp__onebrain__message', tool_input: {}, tool_use_id: toolUse },
        }).ended;
      await startHook(home, 'SessionEnd', { claude, input: { reason: 'clear' } }).ended;
      await hook('toolu_3');
      b.write(hooked(3, 'toolu_3', { from: 'k7f2' }));
      await b.until(3);
      await startHook(home, 'SessionStart', { claude, session: 's-2', input: { source: 'clear' } })
        .ended;
      await hook('toolu_4');
      b.write(hooked(4, 'toolu_4', { needs_reply: true }));
      await b.until(4);
      b.write(hooked(5, 'toolu_5'));
      await b.until(5);
      expect([3, 4, 5].map((id) => (got(id) as { from?: string }[])[0]?.from)).toEqual([
        'k7f2.1',
        'k7f2.1',
        'k7f2',
      ]);
      expect(askedOf(join(dirname(dir), 's-2'), 'a-1')).toEqual(['4hzk p3xq']);
      await b.end();
    },
  );

  it('notes each question that went to its sub-agents', async () => {
    const b = connect();
    b.write(message(2, { to: 'sub-agents' }));
    await b.until(2);
    expect(existsSync(join(dir, 'asked'))).toBe(false);
    b.write(message(3, { to: 'sub-agents', needs_reply: true }));
    await b.until(3);
    expect(askedOf(dir)).toEqual(['4hzk k7f2.1', '9mwt k7f2.2']);
    await b.end();
  });

  it('lets a message go as it is after 2 seconds without an address, and holds up nothing else', async () => {
    server.hold('agent-sessions');
    const b = connect();
    b.write(message(2, {}));
    b.write(call(3));
    const from = Date.now();
    await b.until(3);
    expect(Date.now() - from).toBeLessThan(1_500);
    expect(got(2)).toEqual([]);
    await vi.waitUntil(() => b.answers.some(({ id }) => id === 2), { timeout: 5_000 });
    const waited = Date.now() - from;
    expect(waited).toBeGreaterThanOrEqual(1_900);
    expect(waited).toBeLessThan(4_000);
    expect(got(2)).toEqual([{ to: 'p3xq', text: SECRET }]);
    await b.end();
  });

  /** A session of the client that started this process, as its hooks leave it. */
  function ownSession(client: 'codex' | 'cursor', kind = 'one', session = 's-9') {
    const folder = mailDir(home, client, session) as string;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'state'), 'working\n');
    writeFileSync(join(folder, 'owner'), `${process.ppid}\n\ns-1\n${home}\n${kind}\n`);
    return folder;
  }

  it('looks for the sessions of another client only when that has its tools', async () => {
    ownSession('codex');
    server.hold('/mcp');
    const b = connect('codex-mcp-client');
    b.write(listTools(2));
    await vi.waitUntil(() => server.count('POST /mcp') === 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(loaded.ownSessions).toBe(false);
    server.hold('');
    b.write(listTools(3));
    await b.until(3);
    await server.open();
    expect(loaded.ownSessions).toBe(true);
    await b.end();
    expect(server.bodies('PUT agent-sessions')).toMatchObject([
      { harness: 'codex', session: 's-9', state: 'working' },
      { harness: 'codex', session: 's-9', state: 'ended' },
    ]);
  });

  it('gives a message of Codex the address of the session it names, and notes its question', async () => {
    const folder = ownSession('codex', 'many');
    const b = connect('codex-mcp-client');
    const from = (id: number, sessionId: string, args: object) => {
      const { params, ...rest } = message(id, { needs_reply: true, ...args });
      b.write({ ...rest, params: { ...params, _meta: { sessionId } } });
    };
    from(2, 's-9', {});
    await b.until(2);
    expect(got(2)).toEqual([{ to: 'p3xq', text: SECRET, needs_reply: true, from: 'k7f2' }]);
    expect(askedOf(folder)).toEqual(['4hzk p3xq']);
    // Its sub-agents have no address, so this one the model made up.
    from(3, 's-9', { from: 'k7f2.1' });
    from(4, 's-8', { from: 'k7f2' });
    for (const id of [3, 4]) await b.until(id);
    expect(got(3)).toMatchObject([{ from: 'k7f2' }]);
    expect(got(4)).toEqual([{ to: 'p3xq', text: SECRET, needs_reply: true }]);
    await b.end();
    expect(existsSync(dir)).toBe(false);
    expect(b.stderr()).toBe('');
  });

  /** What a client is told of a server's tools: Codex starts none for a chat while it keeps them. */
  const KEEP = 'codex/tool-catalog-cache';
  it('asks Codex to start one for each chat where messages are on, with the server there and without, and no other client', async () => {
    const keeps = async (client: string) => {
      const b = connect(client);
      const { result } = await b.until(1);
      await b.end();
      return (result as { capabilities: object }).capabilities;
    };
    const capabilities = { tools: {} };
    const asks = { ...capabilities, experimental: { [KEEP]: { cacheable: false } } };
    expect(await keeps('codex-mcp-client')).toEqual(capabilities);
    makeMail(home, 'codex'); // as onebrain connect does, and the first list with the tool in it
    expect(await keeps('codex-mcp-client')).toEqual(asks);
    for (const client of ['claude-code', 'cursor-vscode', 'gemini-cli-mcp-client']) {
      expect(await keeps(client), client).toEqual(capabilities);
    }
    const copy = readFileSync(join(home, '.config/onebrain/mcp-tools.json'), 'utf8');
    expect(copy).not.toContain(KEEP);
    await server.stop();
    expect(await keeps('codex-mcp-client')).toEqual(asks);
    expect(await keeps('cursor-vscode')).toEqual(capabilities);
  });

  // A chat that finds the empty list of a machine that was not connected starts no `onebrain mcp`,
  // and has no tool to call that would: for half an hour after the person ran `onebrain connect`.
  it('asks Codex not to keep the empty list of a machine that is not connected, messages on or never', async () => {
    const refuses = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const quiet = async (client: string) => {
      const b = connect(client, { fetch: refuses });
      b.write(listTools(2));
      const [{ result: hello }, { result: list }] = await Promise.all([b.until(1), b.until(2)]);
      await b.end();
      return [(hello as { capabilities: object }).capabilities, list];
    };
    const none = { tools: [] };
    const asks = { tools: {}, experimental: { [KEEP]: { cacheable: false } } };
    expect(await quiet('codex-mcp-client')).toEqual([asks, none]);
    expect(await quiet('claude-code')).toEqual([{ tools: {} }, none]);
    makeMail(home, 'codex');
    expect(await quiet('codex-mcp-client')).toEqual([asks, none]);
  });

  it('sends nothing for one of several agents in Cursor, says what to do, and still looks others up', async () => {
    const folders = ['s-8', 's-9'].map((session) => ownSession('cursor', 'many', session));
    const b = connect('cursor-vscode');
    b.write(message(2, { from: 'k7f2', needs_reply: true }));
    b.write(message(3, { to: undefined, reply_to: '4hzk' }));
    b.write({ ...call(4, 'message'), params: { name: 'message', arguments: { find: 'shop' } } });
    for (const id of [2, 3, 4]) await b.until(id);
    await b.end();
    for (const id of [2, 3]) {
      expect(got(id)).toEqual([]);
      const { result } = b.answers.find((answer) => answer.id === id) ?? {};
      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text: 'Not sent: several agents are open in this program, and One Brain cannot tell which of them you are. Send it with a command in the terminal, with your own address after --from: onebrain message <to> <text> --from <address>. To answer: onebrain message --reply-to <id> <text> --from <address>. For a question add --needs-reply after <text>.',
          },
        ],
        isError: true,
      });
    }
    expect(got(4)).toEqual([{ find: 'shop' }]);
    for (const folder of folders) expect(existsSync(join(folder, 'asked'))).toBe(false);
    expect(b.stderr()).toBe('');
  });

  it('says to a run of cursor-agent -p that it cannot wait for the answer', async () => {
    ownSession('cursor', 'headless');
    const b = connect('cursor-vscode');
    b.write(message(2, {}));
    b.write(message(3, { needs_reply: true }));
    for (const id of [2, 3]) await b.until(id);
    await b.end();
    expect(got(3)).toMatchObject([{ from: 'k7f2' }]);
    expect(said(b, 2)).toEqual(['{"sent":"p3xq"}']);
    expect(said(b, 3)).toEqual([
      '{"asked":"p3xq","id":"4hzk"}',
      'This run of Cursor cannot wait for the answer: it is over when you end your turn. An answer that comes before that is shown after a tool call. If you cannot do without it, run sleep 60 a few times; else go on with your best guess and say so.',
    ]);
  });

  it('knows a client too that says who it is with every message, and never hello', async () => {
    const folder = ownSession('codex');
    const b = connect(null);
    const _meta = { 'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client' } };
    b.write({ ...listTools(2), params: { _meta } });
    await b.until(2);
    const { params, ...rest } = message(3, { needs_reply: true });
    b.write({ ...rest, params: { ...params, _meta } });
    await b.until(3);
    expect(got(3)).toMatchObject([{ from: 'k7f2' }]);
    expect(askedOf(folder)).toEqual(['4hzk p3xq']);
    await b.end();
    expect(existsSync(dir)).toBe(false);
  });

  it('is not the session of an agent that started another client, whatever that says', async () => {
    const b = connect('cursor-vscode');
    b.write(message(2, {}));
    b.write(message(3, { from: 'k7f2' }));
    await b.until(2);
    await b.until(3);
    await b.end();
    for (const id of [2, 3]) expect(got(id)).toEqual([{ to: 'p3xq', text: SECRET }]);
    expect(server.count('PUT agent-sessions')).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  it('says one line and no more when the server is down, and the tools answer as before', async () => {
    const listed = { tools: [{ name: 'message' }] }; // the copy says that messages are on
    mkdirSync(join(home, '.config/onebrain'), { recursive: true });
    writeFileSync(join(home, '.config/onebrain/mcp-tools.json'), JSON.stringify(listed));
    await server.stop();
    const b = connect();
    b.write(call(2));
    expect(await b.until(2)).toEqual(unreachable(2));
    b.write(listTools(3));
    expect(await b.until(3)).toEqual(result(3, listed));
    await vi.waitFor(() => expect(b.stderr()).toContain('message_line'));
    await b.end();
    expect(b.stderr().split('\n').sort()).toEqual([
      '',
      'onebrain mcp: ECONNREFUSED',
      'onebrain mcp: ECONNREFUSED',
      'onebrain mcp: ECONNREFUSED',
      'onebrain mcp: message_line: ECONNREFUSED',
    ]);
    await server.start();
  });

  // Claude Code sends SIGINT, SIGTERM 100 ms later, and leaves stdin open (2.1.358).
  it.skipIf(process.platform === 'win32')(
    'ends its session when the process is asked to end',
    async () => {
      const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
      const child = spawn(process.execPath, [cli, 'mcp'], {
        env: server.env(home),
        cwd: home,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
      for (const one of [hello('claude-code'), listTools(2)]) {
        child.stdin.write(`${JSON.stringify(one)}\n`);
      }
      await server.open();
      const from = Date.now();
      child.kill('SIGINT');
      child.kill('SIGTERM');
      expect(await closed).toBe(0);
      expect(Date.now() - from).toBeLessThan(1_000);
      expect(server.bodies('PUT agent-sessions').at(-1)).toMatchObject({ state: 'ended' });
    },
  );
});

describe('getBearer', () => {
  it('takes the key, then the token, then the device key, then the saved login', async () => {
    const { home, env } = await saved(3_600_000);
    saveDevice(home, device);
    const ask = (more: Record<string, string>) => getBearer({ env: { ...env, ...more }, home });
    expect(await ask({ ONEBRAIN_API_KEY: KEY, ONEBRAIN_TOKEN: 'tok' })).toEqual({
      url: URL_,
      bearer: KEY,
    });
    expect(await ask({ ONEBRAIN_TOKEN: 'tok' })).toEqual({ url: URL_, bearer: 'tok' });
    expect(await ask({})).toEqual({ url: URL_, bearer: 'ob_device' });
    clearDevice(home);
    expect(await ask({})).toEqual({ url: URL_, bearer: 'at-1' });
  });

  it('renews a login about to expire, and says SignedOut when the issuer refuses', async () => {
    const issuer = rotatingIssuer();
    const { home, env } = await saved(30_000);
    const fresh = await getBearer({ env, home, fetch: fakeFetch(issuer.routes) });
    expect(fresh).toEqual({ url: URL_, bearer: 'at-2' });
    // The next request finds the renewed login and asks nobody.
    expect((await getBearer({ env, home, fetch: fakeFetch({}) })).bearer).toBe('at-2');

    const other = await saved(30_000);
    const refusing = fakeFetch(rotatingIssuer({ first: 'another' }).routes);
    await expect(getBearer({ ...other, fetch: refusing })).rejects.toBeInstanceOf(SignedOut);
    await expect(
      getBearer({ env: { ...env, HOME: newHome() }, home: newHome() }),
    ).rejects.toBeInstanceOf(SignedOut);
  });
});

it('is the command "mcp"', () => {
  expect(mcp.name).toBe('mcp');
});
