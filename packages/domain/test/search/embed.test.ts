import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@onebrain/core';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createEmbedder } from '../../src/search/embed.ts';

// loadEnv's EMBEDDINGS defaults to 'local', so these embedders really call the test server.
const embedderFor = (path: string, timeoutMs?: number) =>
  createEmbedder(
    loadEnv({ EMBED_URL: path.startsWith('http') ? path : `${base}${path}` }),
    timeoutMs,
  );

const vector = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
let server: Server;
let base: string;
const seen: unknown[] = [];
const authorizations: (string | undefined)[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (part) => {
      body += part;
    });
    req.on('end', () => {
      if (req.url === '/slow') {
        setTimeout(() => res.end(JSON.stringify({ embedding: vector, modelId: 'fake' })), 3_000);
      } else if (req.url === '/broken') {
        res.writeHead(500).end('{}');
      } else if (req.url === '/busy') {
        res.writeHead(409).end('{}');
      } else if (req.url === '/warming') {
        res.writeHead(503).end('{"error":{"code":"warming_up","message":"loading"}}');
      } else if (req.url === '/short') {
        res.end(JSON.stringify({ embedding: [1, 2, 3], modelId: 'fake' }));
      } else if (req.url === '/auth') {
        authorizations.push(req.headers.authorization);
        res.end(JSON.stringify({ embedding: vector, modelId: 'fake' }));
      } else {
        seen.push(JSON.parse(body));
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ embedding: vector, modelId: 'fake' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

it('posts the text and kind to EMBED_URL and returns the embedding', async () => {
  expect(await embedderFor('/embed')('acme renewal', 'query')).toEqual({
    embedding: vector,
    modelId: 'fake',
  });
  expect(seen).toEqual([{ text: 'acme renewal', kind: 'query' }]);
});

it('sends the workspace and gives null while the workspace re-embeds', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  expect(await embedderFor('/embed')('acme', 'query', workspaceId)).toEqual({
    embedding: vector,
    modelId: 'fake',
  });
  expect(seen.at(-1)).toEqual({ text: 'acme', kind: 'query', workspaceId });
  expect(await embedderFor('/busy')('acme', 'query', workspaceId)).toBeNull();
});

it('gives null while the worker loads its model, and logs nothing for it', async () => {
  const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await embedderFor('/warming')('acme', 'query')).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it('returns null after 2 seconds by default', async () => {
  const started = Date.now();
  expect(await embedderFor('/slow')('acme', 'query')).toBeNull();
  const took = Date.now() - started;
  expect(took).toBeGreaterThanOrEqual(1_900);
  expect(took).toBeLessThan(2_900);
});

it('returns null on an error answer, a wrong vector, or no server', async () => {
  expect(await embedderFor('/broken')('acme', 'query')).toBeNull();
  expect(await embedderFor('/short')('acme', 'query')).toBeNull();
  expect(await embedderFor('http://127.0.0.1:1/embed', 200)('acme', 'query')).toBeNull();
});

it('sends WORKER_EMBED_TOKEN as a bearer token, and none without it', async () => {
  const token = ['embed', 'test', 'token', 'x'.repeat(24)].join('-');
  const url = `${base}/auth`;
  await createEmbedder(loadEnv({ EMBED_URL: url, WORKER_EMBED_TOKEN: token }))('acme', 'query');
  await createEmbedder(loadEnv({ EMBED_URL: url }))('acme', 'query');
  expect(authorizations).toEqual([`Bearer ${token}`, undefined]);
});

it('stops the API from starting in production without WORKER_EMBED_TOKEN', () => {
  for (const EMBEDDINGS of ['local', 'fake']) {
    expect(() => createEmbedder(loadEnv({ NODE_ENV: 'production', EMBEDDINGS }))).toThrow(
      'WORKER_EMBED_TOKEN must be set in production',
    );
  }
  const token = ['embed', 'test', 'token', 'x'.repeat(24)].join('-');
  expect(() =>
    createEmbedder(loadEnv({ NODE_ENV: 'production', WORKER_EMBED_TOKEN: token })),
  ).not.toThrow();
});

it('computes the fake vector in process with EMBEDDINGS=fake and calls nothing', async () => {
  const before = seen.length;
  const embed = createEmbedder(loadEnv({ EMBEDDINGS: 'fake', EMBED_URL: `${base}/embed` }));
  const fake = (await embed('acme renewal', 'query'))?.embedding;
  expect(fake).toHaveLength(1024);
  // Pinned: task 12's worker computes the same numbers for its document vectors.
  expect(fake?.slice(0, 3).map((x) => Number(x.toFixed(6)))).toEqual([
    -0.031448, -0.040903, -0.05118,
  ]);
  expect(Math.hypot(...(fake ?? []))).toBeCloseTo(1, 6);
  expect(await embed('acme renewal', 'document')).toEqual({ embedding: fake, modelId: 'fake' });
  expect(seen).toHaveLength(before);
});
