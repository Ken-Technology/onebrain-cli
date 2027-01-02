import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmbedder, queryCache } from '../../src/search/embed.ts';

const vector = (modelId: string) => ({ embedding: [1], modelId });

describe('queryCache', () => {
  it('drops the least recently used entry past its size, and an entry past its age', () => {
    let clock = 0;
    const cache = queryCache(2, 1_000, () => clock);
    cache.set('a', vector('a'));
    cache.set('b', vector('b'));
    expect(cache.get('a')?.modelId).toBe('a'); // a is now the most recent
    cache.set('c', vector('c'));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size()).toBe(2);
    clock = 999;
    expect(cache.get('c')?.modelId).toBe('c');
    clock = 1_000;
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBeUndefined();
  });
});

describe('createEmbedder keeps query embeddings', () => {
  const calls: { text: string; kind: string; workspaceId?: string }[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => {
      raw += part;
    });
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embedding: Array(1024).fill(0.5), modelId: 'm' }));
    });
  });
  let embed: ReturnType<typeof createEmbedder>;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    embed = createEmbedder(
      loadEnv({ EMBEDDINGS: 'local', EMBED_URL: `http://127.0.0.1:${port}/embed` }),
    );
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('asks the worker once for a repeated query of one workspace, and every time for a document', async () => {
    expect(await embed('acme renewal', 'query', 'w1')).toEqual({
      embedding: Array(1024).fill(0.5),
      modelId: 'm',
    });
    // The second time it is the kept one, and says so: its model is not news (recallWait).
    expect(await embed('acme renewal', 'query', 'w1')).toEqual({
      embedding: Array(1024).fill(0.5),
      modelId: 'm',
      kept: true,
    });
    await embed('acme renewal', 'query', 'w2');
    await embed('acme renewal', 'document', 'w1');
    await embed('acme renewal', 'document', 'w1');
    expect(calls.map((call) => [call.kind, call.workspaceId])).toEqual([
      ['query', 'w1'],
      ['query', 'w2'],
      ['document', 'w1'],
      ['document', 'w1'],
    ]);
  });

  it('keeps no answer that was not a vector', async () => {
    calls.length = 0;
    status = 503;
    expect(await embed('pricing', 'query', 'w1')).toBeNull();
    status = 200;
    expect(await embed('pricing', 'query', 'w1')).not.toBeNull();
    expect(await embed('pricing', 'query', 'w1')).not.toBeNull();
    expect(calls).toHaveLength(2);
  });
});
