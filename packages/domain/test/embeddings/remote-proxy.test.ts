// A server that reaches its embeddings endpoint through a proxy: Node follows the proxy settings of the
// environment for fetch, and the calls to the endpoint go the way fetch goes (remote.ts, DEV-35179). Node
// reads those settings when it starts, so each case is a process of its own.
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { type FakeEndpoint, fakeEndpoint } from './helpers.ts';

const REMOTE = new URL('../../src/embeddings/remote.ts', import.meta.url).href;
// Two texts, one after the other: the sizes of their vectors, or what the error says.
const SCRIPT = `
  const { createRemoteEmbedder, errorText } = await import(${JSON.stringify(REMOTE)});
  const [endpoint, allowPrivate] = process.argv.slice(1);
  const embedder = createRemoteEmbedder({
    endpoint, model: 'test-model', apiKey: null, allowPrivate: allowPrivate === 'true', timeoutMs: 20_000,
  });
  const sizes = async () => [
    (await embedder.embed('acme', 'query')).length,
    (await embedder.embed('globex', 'query')).length,
  ];
  console.log(JSON.stringify(await sizes().catch(errorText)));
  process.exit(0);`;

let endpoint: FakeEndpoint;
/** What the proxy was asked to reach. It reaches 127.0.0.1 alone, and refuses any other host. */
const asked: string[] = [];
const proxy = createServer((req, res) => {
  asked.push(`${req.method} ${req.url}`);
  res.writeHead(502).end();
});
proxy.on('connect', (req, client) => {
  asked.push(`${req.url}`);
  client.on('error', () => {});
  const [host, port] = `${req.url}`.split(':');
  if (host !== '127.0.0.1') return void client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  const server = connect(Number(port), host, () => {
    client.write('HTTP/1.1 200 OK\r\n\r\n');
    client.pipe(server).pipe(client);
  });
  server.on('error', () => client.destroy());
});
let at: string;
beforeAll(async () => {
  endpoint = await fakeEndpoint();
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  at = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});
afterAll(() => {
  endpoint?.close();
  proxy.closeAllConnections();
  proxy.close();
});
beforeEach(() => {
  endpoint.reset();
  asked.length = 0;
});

/** What a process with these settings, and none of this one's, gets from the endpoint. */
const embedded = (env: Record<string, string>, url = endpoint.url, allowPrivate = true) =>
  new Promise<unknown>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=module', '-e', SCRIPT, url, `${allowPrivate}`],
      { env: { PATH: process.env.PATH, ...env } },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout))),
    );
  });
const VECTORS = [1024, 1024];

it.each([
  ['NODE_USE_ENV_PROXY', { NODE_USE_ENV_PROXY: '1' }],
  ['--use-env-proxy', { NODE_OPTIONS: '--use-env-proxy' }],
])('goes through the proxy when Node follows its settings by %s', async (_, on) => {
  expect(await embedded({ ...on, HTTP_PROXY: at })).toEqual(VECTORS);
  expect(new Set(asked)).toEqual(new Set([`127.0.0.1:${endpoint.port}`]));
  expect(endpoint.seen.map(({ body }) => body.input)).toEqual([['acme'], ['globex']]);
});

it('reaches an https endpoint through the proxy too, also when HTTP_PROXY alone names one', async () => {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY']) {
    asked.length = 0;
    expect(
      await embedded({ NODE_USE_ENV_PROXY: '1', [name]: at }, 'https://models.example/v1'),
      name,
    ).toBe('The embeddings endpoint could not be reached or did not answer JSON');
    expect(asked, name).toEqual(['models.example:443']);
  }
});

it.each(['127.0.0.1', 'localhost,127.0.0.1', 'localhost 127.0.0.1', '*'])(
  'goes direct to a host that NO_PROXY names: %s',
  async (NO_PROXY) => {
    expect(await embedded({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: at, NO_PROXY })).toEqual(VECTORS);
    expect(asked).toEqual([]);
    expect(endpoint.seen).toHaveLength(2);
  },
);

it('goes through the proxy when NO_PROXY names other hosts', async () => {
  const NO_PROXY = 'localhost,.example.com';
  expect(await embedded({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: at, NO_PROXY })).toEqual(VECTORS);
  expect(asked.length).toBeGreaterThan(0);
});

it('goes direct, on one kept connection, when Node was not told to follow the settings', async () => {
  const before = endpoint.connections();
  expect(await embedded({ HTTP_PROXY: at, HTTPS_PROXY: at })).toEqual(VECTORS);
  expect(asked).toEqual([]);
  expect(endpoint.connections() - before).toBe(1);
});

it('asks the proxy for no private address when the server allows none', async () => {
  const env = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: at };
  for (const host of ['localhost', '127.0.0.1']) {
    expect(await embedded(env, `https://${host}:${endpoint.port}/v1`, false)).toBe(
      `The endpoint host ${host} resolves to a private address`,
    );
  }
  expect(await embedded(env, endpoint.url, false)).toBe('The endpoint must use https');
  expect(asked).toEqual([]);
});
