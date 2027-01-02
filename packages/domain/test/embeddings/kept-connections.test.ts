// The kept connections to an embeddings endpoint are one pool for every workspace of the process
// (remote.ts, DEV-35179). From its security review: a request that shares a connection with another
// workspace's carries its own key and reads its own answer, and a text goes out twice at the most.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createRemoteEmbedder, errorText } from '../../src/embeddings/remote.ts';

// Built at run time from parts: never a secret-shaped literal in a file.
const key = (name: string) => ['kept', name, 'key'].join('-');
const bearer = (name: string) => `Bearer ${key(name)}`;

/** The vector the endpoint gives this text under this key at this path, and under no other. */
const vectorOf = (authorization: string | undefined, path: string | undefined, text: string) => {
  const digest = createHash('sha256').update(`${authorization}|${path}|${text}`).digest();
  return Array.from({ length: 1024 }, (_, i) => (i < 32 ? (digest[i] as number) / 255 : 0));
};

type Mode =
  | 'answer'
  | 'hang-up'
  | 'redirect'
  | 'echo-500'
  | 'echo-not-json'
  | 'bad-gzip'
  | 'silent';
type Arrival = { connection: number; path?: string; authorization?: string; text: string };

async function endpointOf() {
  const arrivals: Arrival[] = [];
  const sockets = new Map<Socket, number>();
  const state = { mode: 'answer' as Mode, delayMs: 0, redirectTo: '' };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => {
      raw += part;
    });
    req.on('end', () => {
      const [text] = (JSON.parse(raw) as { input: [string] }).input;
      const { authorization } = req.headers;
      const connection = sockets.get(req.socket) as number;
      arrivals.push({ connection, path: req.url, authorization, text });
      if (state.mode === 'hang-up' || text.includes('poison')) return void req.socket.destroy();
      if (state.mode === 'silent') return;
      if (state.mode === 'redirect') {
        return void res.writeHead(307, { location: state.redirectTo }).end();
      }
      // What a provider's error page may hold: the text it was sent and the key it was sent with.
      const echo = JSON.stringify({ error: { message: `bad input ${text} for ${authorization}` } });
      if (state.mode === 'echo-500') return void res.writeHead(500).end(echo);
      if (state.mode === 'echo-not-json') return void res.writeHead(200).end(`<html>${echo}`);
      if (state.mode === 'bad-gzip') {
        const broken = Buffer.concat([gzipSync(echo).subarray(0, 20), Buffer.from(echo)]);
        return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(broken);
      }
      const data = [{ index: 0, embedding: vectorOf(authorization, req.url, text) }];
      setTimeout(() => res.writeHead(200).end(JSON.stringify({ data })), state.delayMs);
    });
  });
  server.on('connection', (socket) => sockets.set(socket, sockets.size + 1));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrivals,
    state,
    connections: () => sockets.size,
    /** Its side of every connection that is open: between two requests, the kept ones. */
    open: () => [...sockets.keys()].filter((socket) => !socket.destroyed).length,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
type Endpoint = Awaited<ReturnType<typeof endpointOf>>;

let one: Endpoint;
let two: Endpoint;
beforeAll(async () => {
  one = await endpointOf();
  two = await endpointOf();
});
afterAll(() => {
  one?.close();
  two?.close();
});
beforeEach(() => {
  for (const endpoint of [one, two]) {
    endpoint.arrivals.length = 0;
    Object.assign(endpoint.state, { mode: 'answer', delayMs: 0 });
  }
});

const remote = (endpoint: string, apiKey: string | null, timeoutMs = 5_000) =>
  createRemoteEmbedder({ endpoint, model: 'test-model', apiKey, allowPrivate: true, timeoutMs });
const failure = (embedder: ReturnType<typeof remote>, text: string) =>
  embedder.embed(text, 'query').then(
    () => 'no failure',
    (error: unknown) => errorText(error),
  );

it('requests of three embedders share connections: each carries its own key and path and reads its own answer', async () => {
  const callers = [
    { endpoint: `${one.url}/v1`, name: 'x', path: '/v1/embeddings' },
    { endpoint: `${one.url}/v1`, name: 'y', path: '/v1/embeddings' },
    { endpoint: `${one.url}/other/v1`, name: null, path: '/other/v1/embeddings' },
  ];
  let asked = 0;
  const ask = async (i: number, text: string) => {
    asked += 1;
    const { endpoint, name, path } = callers[i % 3] as (typeof callers)[number];
    const got = await remote(endpoint, name && key(name)).embed(text, 'query');
    expect(got, text).toEqual(vectorOf(name === null ? undefined : bearer(name), path, text));
  };
  // In turns, then at once (with an answer that takes a while, so requests overlap), then in turns.
  for (let i = 0; i < 12; i += 1) await ask(i, `turn ${i}`);
  one.state.delayMs = 15;
  for (let round = 0; round < 4; round += 1) {
    await Promise.all(Array.from({ length: 24 }, (_, i) => ask(i, `at once ${round} ${i}`)));
  }
  one.state.delayMs = 0;
  for (let i = 0; i < 12; i += 1) await ask(i * 2, `after ${i}`);

  expect(one.arrivals).toHaveLength(asked);
  expect(two.arrivals).toEqual([]);
  // Connections really were shared between keys, and were far fewer than the requests.
  const keysOn = new Map<number, Set<string>>();
  for (const { connection, authorization } of one.arrivals) {
    keysOn.set(connection, (keysOn.get(connection) ?? new Set()).add(`${authorization}`));
  }
  expect([...keysOn.values()].filter((keys) => keys.size > 1).length).toBeGreaterThan(0);
  expect(one.connections()).toBeLessThanOrEqual(24);
});

it('two endpoints with two keys: neither key and no text reaches the other endpoint', async () => {
  const [a, b] = [remote(`${one.url}/v1`, key('a')), remote(`${two.url}/v1`, key('b'))];
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      (i % 2 ? a : b).embed(`${i % 2 ? 'a' : 'b'} ${i}`, 'query'),
    ),
  );
  const from = ({ arrivals }: Endpoint) =>
    arrivals.map(({ authorization, text }) => [authorization, text.slice(0, 1)]);
  expect(from(one)).toEqual(Array(20).fill([bearer('a'), 'a']));
  expect(from(two)).toEqual(Array(20).fill([bearer('b'), 'b']));
});

it('a text goes out twice at the most, however many kept connections the endpoint hangs up', async () => {
  for (const more of [1, 4, 24]) {
    // Requests at once leave that many kept connections, or more from the tests above.
    one.state.delayMs = 100;
    await Promise.all(
      Array.from({ length: more }, (_, i) =>
        remote(`${one.url}/v1`, key('x')).embed(`${i}`, 'query'),
      ),
    );
    const [kept, made] = [one.open(), one.connections()];
    expect(kept).toBeGreaterThanOrEqual(more);
    one.arrivals.length = 0;
    one.state.mode = 'hang-up';
    expect(await failure(remote(`${one.url}/v1`, key('x')), 'the one text')).toBe(
      'The embeddings endpoint could not be reached or did not answer JSON',
    );
    // On a kept connection, then once on a new one, to the same place with the same key.
    const sent = one.arrivals.map(({ connection, ...rest }) => ({
      ...rest,
      fresh: connection > made,
    }));
    const same = { path: '/v1/embeddings', authorization: bearer('x'), text: 'the one text' };
    expect(sent).toEqual([
      { ...same, fresh: false },
      { ...same, fresh: true },
    ]);
    expect(one.connections()).toBe(made + 1);
    // The other kept connections stay for whoever asks next.
    await expect.poll(() => one.open()).toBe(kept - 1);
    one.state.mode = 'answer';
  }
  expect(two.arrivals).toEqual([]);
});

it('a text the endpoint hangs up on goes out twice at the most while others are answered', async () => {
  let going = true;
  let answered = 0;
  // Six callers in turn: every answer leaves a kept connection behind for a moment.
  const others = Array.from({ length: 6 }, async (_, lane) => {
    while (going) {
      await remote(`${one.url}/v1`, key('y')).embed(`fine ${lane} ${answered}`, 'query');
      answered += 1;
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  });
  await expect.poll(() => answered).toBeGreaterThan(20);
  try {
    for (let i = 0; i < 10; i += 1) {
      await failure(remote(`${one.url}/v1`, key('x')), `poison ${i}`);
      const sent = one.arrivals.filter(({ text }) => text === `poison ${i}`);
      expect([1, 2]).toContain(sent.length); // once when no connection was free: it was a new one
      expect(sent.every(({ authorization }) => authorization === bearer('x'))).toBe(true);
    }
  } finally {
    going = false;
    await Promise.all(others);
  }
});

it('does not follow a redirect to another endpoint', async () => {
  Object.assign(one.state, { mode: 'redirect', redirectTo: `${two.url}/v1/embeddings` });
  expect(await failure(remote(`${one.url}/v1`, key('x')), 'redirected')).toBe(
    'The embeddings endpoint answered 307',
  );
  expect(one.arrivals).toHaveLength(1);
  expect(two.arrivals).toEqual([]);
});

it.each<[Mode, string]>([
  ['hang-up', 'The embeddings endpoint could not be reached or did not answer JSON'],
  ['echo-500', 'The embeddings endpoint answered 500'],
  ['echo-not-json', 'The embeddings endpoint could not be reached or did not answer JSON'],
  ['bad-gzip', 'The embeddings endpoint could not be reached or did not answer JSON'],
  ['silent', 'The embeddings endpoint did not answer within 300 ms'],
  ['redirect', 'The embeddings endpoint answered 307'],
])(
  'after %s the error says neither text nor key, and the next request reads its own answer',
  async (mode, said) => {
    one.state.mode = mode;
    // Short for the silent one alone: a busy machine may take longer over an answer.
    const timeoutMs = mode === 'silent' ? 300 : undefined;
    expect(await failure(remote(`${one.url}/v1`, key('x'), timeoutMs), 'a private prompt')).toBe(
      said,
    );
    one.state.mode = 'answer';
    expect(await remote(`${one.url}/v1`, key('y')).embed(`after ${mode}`, 'query')).toEqual(
      vectorOf(bearer('y'), '/v1/embeddings', `after ${mode}`),
    );
  },
);
