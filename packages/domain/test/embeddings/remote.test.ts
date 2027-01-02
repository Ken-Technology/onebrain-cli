import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPublic,
  checkEndpoint,
  createRemoteEmbedder,
  isPrivateAddress,
  remoteModelId,
} from '../../src/embeddings/remote.ts';
import { basis } from '../chunks/fixture.ts';
import { type FakeEndpoint, fakeEndpoint, WORKSPACE_KEY } from './helpers.ts';

let endpoint: FakeEndpoint;
beforeAll(async () => {
  endpoint = await fakeEndpoint();
});
afterAll(() => endpoint.close());
beforeEach(() => endpoint.reset());

const remote = (overrides: Partial<Parameters<typeof createRemoteEmbedder>[0]> = {}) =>
  createRemoteEmbedder({
    endpoint: endpoint.url,
    model: 'test-model',
    apiKey: WORKSPACE_KEY,
    allowPrivate: true,
    ...overrides,
  });

describe('isPrivateAddress', () => {
  it('is true for loopback, link-local, private, shared, unspecified and mapped addresses, and non-addresses', () => {
    const all = [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      '::ffff:7f00:1',
      'localhost',
    ];
    expect(all.filter((address) => !isPrivateAddress(address))).toEqual([]);
  });
  it('is false for public addresses', () => {
    const all = ['203.0.113.10', '8.8.8.8', '172.32.0.1', '2606:4700::1111'];
    expect(all.filter((address) => isPrivateAddress(address))).toEqual([]);
  });
});

describe('checkEndpoint', () => {
  it('keeps a public https endpoint without its trailing slash', () => {
    expect(checkEndpoint('https://203.0.113.10/v1/', false)).toBe('https://203.0.113.10/v1');
  });
  it.each([
    ['not a url', 'The endpoint is not a URL'],
    ['http://203.0.113.10/v1', 'The endpoint must use https'],
    [
      'https://user:pw@203.0.113.10/v1',
      'The endpoint must not hold a user, a password, a query or a fragment',
    ],
    [
      'https://203.0.113.10/v1?x=1',
      'The endpoint must not hold a user, a password, a query or a fragment',
    ],
    ['https://localhost/v1', 'The endpoint must be a public address'],
    ['https://models.localhost/v1', 'The endpoint must be a public address'],
    ['https://10.0.0.5/v1', 'The endpoint must be a public address'],
    ['https://[::1]/v1', 'The endpoint must be a public address'],
    ['https://169.254.169.254/v1', 'The endpoint must be a public address'],
  ])('refuses %s with 400', (raw, message) => {
    expect(() => checkEndpoint(raw, false)).toThrow(
      expect.objectContaining({ code: 'invalid_request', message }),
    );
  });
  it('allows http and private addresses when EMBEDDINGS_ALLOW_PRIVATE is on', () => {
    expect(checkEndpoint('http://127.0.0.1:9/v1', true)).toBe('http://127.0.0.1:9/v1');
  });
});

describe('assertPublic', () => {
  it('refuses a name that resolves to a private address, and a private IP literal', async () => {
    await expect(assertPublic(new URL('https://localhost/v1'), false)).rejects.toThrow(
      'The endpoint host localhost resolves to a private address',
    );
    await expect(assertPublic(new URL('https://10.0.0.5/v1'), false)).rejects.toThrow(
      'The endpoint host 10.0.0.5 resolves to a private address',
    );
  });
  it('lets a public IP literal through without a lookup, and anything through when private is allowed', async () => {
    await expect(assertPublic(new URL('https://203.0.113.10/v1'), false)).resolves.toBeUndefined();
    await expect(assertPublic(new URL('http://localhost/v1'), true)).resolves.toBeUndefined();
  });
});

describe('createRemoteEmbedder', () => {
  it('posts batches of 64 with the model, 1,024 dimensions and the key, and keeps the input order', async () => {
    const texts = Array.from({ length: 130 }, (_, i) => 'x'.repeat(i + 1));
    expect(await remote().embedMany?.(texts, 'document')).toEqual(
      texts.map((text) => basis(text.length)),
    );
    expect(endpoint.seen.map((seen) => seen.body.input.length)).toEqual([64, 64, 2]);
    expect(endpoint.seen[0]).toMatchObject({
      path: '/v1/embeddings',
      authorization: `Bearer ${WORKSPACE_KEY}`,
      body: { model: 'test-model', dimensions: 1024 },
    });
  });
  it('sends no authorization header without a key', async () => {
    await remote({ apiKey: null }).embed('acme', 'query');
    expect(endpoint.seen[0]?.authorization).toBeUndefined();
  });
  it('names its rows by the model and where it runs', () => {
    expect(remote().modelId).toBe(`test-model@127.0.0.1:${endpoint.port}/v1`);
    expect(remoteModelId('text-embedding-3-small', 'https://api.openai.com/v1')).toBe(
      'text-embedding-3-small@api.openai.com/v1',
    );
  });
  it('fails clearly on a wrong number of dimensions', async () => {
    endpoint.state.dimensions = 1536;
    await expect(remote().embed('acme', 'document')).rejects.toThrow(
      'The endpoint returned 1536 dimensions; One Brain stores 1,024',
    );
  });
  it('fails on an error status and on a timeout', async () => {
    endpoint.state.status = 401;
    await expect(remote().embed('acme', 'document')).rejects.toThrow(
      'The embeddings endpoint answered 401',
    );
    Object.assign(endpoint.state, { status: 200, delayMs: 1_000 });
    await expect(remote({ timeoutMs: 200 }).embed('acme', 'document')).rejects.toThrow(
      'The embeddings endpoint did not answer within 200 ms',
    );
  });
  it('keeps its connection for the next request, also of another embedder', async () => {
    const before = endpoint.connections();
    for (const text of ['acme', 'globex', 'initech']) await remote().embed(text, 'query');
    await remote({ apiKey: null, model: 'other-model' }).embed('acme', 'query');
    expect(endpoint.seen).toHaveLength(4);
    expect(endpoint.connections() - before).toBeLessThanOrEqual(1);
  });
  it('asks once more, on a new connection, when the endpoint closed the kept one', async () => {
    await remote().embed('acme', 'query');
    const before = endpoint.connections();
    endpoint.state.hangUps = 1;
    expect(await remote().embed('globex', 'query')).toEqual(basis(6));
    expect(endpoint.connections() - before).toBe(1);
    // A connection that was new gives no second try: the endpoint is in trouble, not a kept one old.
    await remote().embed('acme', 'query'); // the second try's connection was not kept: this one's is
    endpoint.state.hangUps = 5;
    endpoint.seen.length = 0;
    await expect(remote().embed('initech', 'query')).rejects.toThrow(
      'The embeddings endpoint could not be reached or did not answer JSON',
    );
    expect(endpoint.seen).toHaveLength(2); // on the kept one, then on a new one
  });
  it('gives up on an answer that stops halfway, and does not ask again', async () => {
    const half = createServer((req, res) => {
      req.resume().on('end', () => {
        asked += 1;
        if (asked === 1) return void res.end('{"data":[]}');
        res.writeHead(200, { 'content-length': '100' }).write('{"data":[');
        setTimeout(() => req.socket.resetAndDestroy(), 20);
      });
    });
    let asked = 0;
    await new Promise<void>((resolve) => half.listen(0, '127.0.0.1', resolve));
    const at = remote({ endpoint: `http://127.0.0.1:${(half.address() as AddressInfo).port}/v1` });
    await expect(at.embed('acme', 'query')).rejects.toThrow('returned 0 embeddings for 1 texts');
    await expect(at.embed('acme', 'query')).rejects.toThrow('did not answer JSON');
    expect(asked).toBe(2);
    half.close();
  });
  it.each([
    ['plain', {}, Buffer.from('{"data":[')],
    ['compressed', { 'content-encoding': 'gzip' }, gzipSync('{"data":[]}').subarray(0, 12)],
  ])(
    'gives up in time on a %s answer that goes silent after its headers',
    async (_, headers, part) => {
      const silent = createServer((req, res) => {
        req.resume().on('end', () => res.writeHead(200, headers).write(part));
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      const { port } = silent.address() as AddressInfo;
      try {
        await expect(
          remote({ endpoint: `http://127.0.0.1:${port}/v1`, timeoutMs: 200 }).embed(
            'acme',
            'query',
          ),
        ).rejects.toThrow('The embeddings endpoint did not answer within 200 ms');
      } finally {
        silent.closeAllConnections();
        silent.close();
      }
    },
  );
  it('reads an answer that the endpoint compressed', async () => {
    endpoint.state.gzip = true;
    expect(await remote().embed('acme', 'query')).toEqual(basis(4));
  });
  it('refuses plain http, a private IP and a name that resolves privately, before sending anything', async () => {
    const before = endpoint.connections();
    const at = (url: string) =>
      remote({ endpoint: url, allowPrivate: false }).embed('acme', 'document');
    await expect(at(endpoint.url)).rejects.toThrow('The endpoint must use https');
    await expect(at(`https://127.0.0.1:${endpoint.port}/v1`)).rejects.toThrow(
      'The endpoint host 127.0.0.1 resolves to a private address',
    );
    await expect(at(`https://localhost:${endpoint.port}/v1`)).rejects.toThrow(
      'The endpoint host localhost resolves to a private address',
    );
    expect(endpoint.seen).toEqual([]);
    expect(endpoint.connections()).toBe(before); // nor opens a connection
  });
});
