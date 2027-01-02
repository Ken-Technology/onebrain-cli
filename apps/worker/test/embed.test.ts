import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@onebrain/core';
import { createEmbedder, localModelId, type WorkerDeps } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeEmbedding, getEmbedder, type LocalEmbedder, laned } from '../src/embed.ts';
import { createEmbedServer, startServer } from '../src/server.ts';

// Loading the real model with EMBEDDINGS=fake is a bug: make it fail loudly.
vi.mock('@huggingface/transformers', () => {
  throw new Error('the model must not load with EMBEDDINGS=fake');
});

describe('the fake embedder', () => {
  it('returns a normalized 1,024-number vector that depends only on the text', async () => {
    const v = fakeEmbedding('acme renewal');
    expect(v).toHaveLength(1024);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
    // The same three numbers are pinned in task 13's test of the API's in-process fakeEmbedding.
    expect(v.slice(0, 3).map((x) => Number(x.toFixed(6)))).toEqual([
      -0.031448, -0.040903, -0.05118,
    ]);
    expect(fakeEmbedding('acme renewal')).toEqual(v);
    expect(fakeEmbedding('something else')).not.toEqual(v);
    const embedder = getEmbedder({ EMBEDDINGS: 'fake' });
    expect(embedder.modelId).toBe('fake');
    expect(await embedder.embed('acme renewal', 'query')).toEqual(v);
    expect(getEmbedder({ EMBEDDINGS: 'fake' })).toBe(embedder);
  });
});

describe('the local embedder lanes', () => {
  it('runs a query behind five queued documents second, not sixth', async () => {
    const done: string[] = [];
    const slow = laned(async (text) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      done.push(text);
      return fakeEmbedding(text);
    });
    const documents = [1, 2, 3, 4, 5].map((i) => slow(`document ${i}`, 'document'));
    const query = slow('query', 'query');
    expect(await query).toEqual(fakeEmbedding('query'));
    await Promise.all(documents);
    expect(done).toEqual([
      'document 1',
      'query',
      'document 2',
      'document 3',
      'document 4',
      'document 5',
    ]);
  });

  it('passes a failure to its caller and goes on with the next', async () => {
    const run = laned(async (text) => {
      if (text === 'bad') throw new Error('no');
      return fakeEmbedding(text);
    });
    await expect(run('bad', 'document')).rejects.toThrow('no');
    expect(await run('good', 'query')).toEqual(fakeEmbedding('good'));
  });
});

describe('POST /embed while the model loads', () => {
  it('answers 503 warming_up until the local model is ready, then embeds', async () => {
    let ready = false;
    let warmed = 0;
    const local: LocalEmbedder = {
      modelId: 'fake',
      embed: async (text) => fakeEmbedding(text),
      warm: async () => {
        warmed += 1;
      },
      ready: () => ready,
    };
    const server = createEmbedServer(local);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/embed`;
    const ask = () =>
      fetch(at, { method: 'POST', body: JSON.stringify({ text: 'acme', kind: 'query' }) });
    try {
      const warming = await ask();
      expect(warming.status).toBe(503);
      expect(await warming.json()).toMatchObject({ error: { code: 'warming_up' } });
      expect(warmed).toBe(1);
      ready = true;
      expect((await ask()).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('POST /embed', () => {
  let url: string;
  let close: () => void;
  beforeAll(async () => {
    const server = createEmbedServer(getEmbedder({ EMBEDDINGS: 'fake' }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  const post = (body: string, path = '/embed') =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

  it('answers with the embedding and the model id', async () => {
    const response = await post(JSON.stringify({ text: 'acme renewal', kind: 'query' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      embedding: fakeEmbedding('acme renewal'),
      modelId: 'fake',
    });
  });

  it('answers 400 for a bad body and 404 elsewhere', async () => {
    for (const body of [
      '{"text":"x","kind":"other"}',
      '{"kind":"query"}',
      `{"text":"${'x'.repeat(8001)}","kind":"query"}`,
      'not json',
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post('{}', '/other')).status).toBe(404);
    expect((await fetch(`${url}/embed`)).status).toBe(404);
  });
});

describe('POST /embed with WORKER_EMBED_TOKEN', () => {
  // Built at run time: never a secret-shaped literal in a file.
  const token = ['embed', 'test', 'token', 'x'.repeat(24)].join('-');
  let url: string;
  let close: () => void;
  beforeAll(async () => {
    const server = createEmbedServer(getEmbedder({ EMBEDDINGS: 'fake' }), undefined, token);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/embed`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  const body = JSON.stringify({ text: 'acme', kind: 'query' });
  it('answers 401 with no body without the token or with another one', async () => {
    for (const authorization of [undefined, `Bearer ${token}x`, token, 'Bearer ']) {
      const response = await fetch(url, {
        method: 'POST',
        headers: authorization ? { authorization } : {},
        body,
      });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    }
  });

  it("embeds the API's own call, which sends the token", async () => {
    const embed = createEmbedder(
      loadEnv({ EMBEDDINGS: 'local', EMBED_URL: url, WORKER_EMBED_TOKEN: token }),
    );
    expect(await embed('acme', 'query')).toEqual({
      embedding: fakeEmbedding('acme'),
      modelId: 'fake',
    });
    // Without the setting, the API's call is refused and search runs on full text.
    expect(
      await createEmbedder(loadEnv({ EMBEDDINGS: 'local', EMBED_URL: url }))('acme', 'query'),
    ).toBeNull();
  });

  it('stops the worker from starting in production without it', () => {
    const env = loadEnv({ NODE_ENV: 'production', EMBEDDINGS: 'fake' });
    expect(() => startServer({ env } as WorkerDeps)).toThrow(
      'WORKER_EMBED_TOKEN must be set in production',
    );
  });
});

describe('EMBEDDINGS=remote', () => {
  it("embeds with the server's own endpoint and key, and never loads the local model", async () => {
    const key = ['server', 'test', 'key'].join('-');
    const seen: unknown[] = [];
    const endpoint = createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part as Buffer);
      const { model, input } = JSON.parse(Buffer.concat(parts).toString('utf8'));
      seen.push([req.url, req.headers.authorization, model, input]);
      const data = input.map((text: string, index: number) => ({
        index,
        embedding: fakeEmbedding(text),
      }));
      res.end(JSON.stringify({ data }));
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    const { port } = endpoint.address() as AddressInfo;
    const env = loadEnv({
      EMBEDDINGS: 'remote',
      EMBEDDINGS_REMOTE_URL: `http://127.0.0.1:${port}/v1/`,
      EMBEDDINGS_REMOTE_MODEL: 'embed-1',
      EMBEDDINGS_REMOTE_KEY: key,
      EMBEDDINGS_ALLOW_PRIVATE: 'true',
    });
    try {
      const embedder = getEmbedder(env); // the mock above fails a load of the local model
      expect(embedder.ready()).toBe(true);
      await embedder.warm();
      // The id the API and the loop look vectors up by is the one the worker writes.
      expect(embedder.modelId).toBe(`embed-1@127.0.0.1:${port}/v1`);
      expect(localModelId(env)).toBe(embedder.modelId);
      expect(await embedder.embed('acme', 'query')).toEqual(fakeEmbedding('acme'));
      expect(await embedder.embedMany?.(['a', 'b'], 'document')).toEqual(
        ['a', 'b'].map(fakeEmbedding),
      );
      expect(seen).toEqual([
        ['/v1/embeddings', `Bearer ${key}`, 'embed-1', ['acme']],
        ['/v1/embeddings', `Bearer ${key}`, 'embed-1', ['a', 'b']],
      ]);
    } finally {
      endpoint.close();
    }
    expect(() => loadEnv({ EMBEDDINGS: 'remote' })).toThrow(/needs EMBEDDINGS_REMOTE_URL/);
  });
});
