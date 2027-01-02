import { loadEnv } from '@onebrain/core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { queryOf } from '../../../packages/domain/src/access-rules/look.ts';
import { fakeEmbedding, localEmbedder, MODEL, QUERY_PREFIX } from '../src/embed.ts';
import { runScript } from './helpers.ts';

// The model runs in a worker thread (embed-thread.ts), where vi.mock does not reach: the thread
// loads a stand-in for the package instead, which reports on a BroadcastChannel what the thread
// asked of it. No model is loaded and nothing is downloaded.
const standIn = new URL('./fixtures/stand-in-pipeline.ts', import.meta.url).href;
const vectorOf = (input: string) => Array.from(Float32Array.from(fakeEmbedding(input)));
const heard: Record<string, unknown>[] = [];
const channel = new BroadcastChannel('onebrain-embed-stand-in');
channel.onmessage = (event) => heard.push((event as MessageEvent).data);
afterAll(() => channel.close());
const loadsWith = (threads: number) =>
  heard.filter(
    (m) => m.task && JSON.stringify(m.options).includes(`"intraOpNumThreads":${threads}`),
  ).length;
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 20 });

describe('the local embedder threads', () => {
  it('gives the runtime EMBED_THREADS as its thread count, 3 unless the server says otherwise', async () => {
    // The runtime's own default is one thread per CPU of the host, which a CPU quota does not
    // lower: more threads than the quota have the kernel pause every service in the group.
    const env = loadEnv({});
    expect(env.EMBED_THREADS).toBe(3);
    const embedder = localEmbedder(env.EMBED_THREADS, standIn);
    expect(embedder.ready()).toBe(false);
    expect(await embedder.embed('acme renewal', 'document')).toEqual(vectorOf('acme renewal'));
    expect(embedder.ready()).toBe(true);
    await until(() =>
      expect(heard).toContainEqual({
        task: 'feature-extraction',
        model: MODEL,
        options: { dtype: 'q8', session_options: { intraOpNumThreads: 3 } },
      }),
    );
    expect(loadsWith(3)).toBe(1);
  });

  it('takes a whole number from 1 to 64 and refuses anything else', () => {
    expect(loadEnv({ EMBED_THREADS: '7' }).EMBED_THREADS).toBe(7);
    for (const bad of ['0', '2.5', '65', 'all']) {
      expect(() => loadEnv({ EMBED_THREADS: bad })).toThrow();
    }
  });
});

describe('the length of a text', () => {
  it('reads EMBED_MAX_TOKENS of it with the end token, and all of it when that is not set', async () => {
    // A memory of 20,000 characters takes 7.6 GB, and ends the worker of a small server for good:
    // the job comes back after each restart.
    expect(loadEnv({}).EMBED_MAX_TOKENS).toBeUndefined();
    const { EMBED_MAX_TOKENS } = loadEnv({ EMBED_MAX_TOKENS: '512' });
    const long = 'acme '.repeat(200);
    const bounded = localEmbedder(8, standIn, EMBED_MAX_TOKENS);
    expect(await bounded.embed(long, 'document')).toEqual(vectorOf(long.slice(0, 511)));
    expect(await bounded.embed(long.slice(0, 511), 'document')).toEqual(
      vectorOf(long.slice(0, 511)),
    );
    await until(() => expect(heard).toContainEqual({ counted: long }));
  });

  it('changes nothing where EMBED_MAX_TOKENS is not set', async () => {
    const long = 'other '.repeat(4_000);
    const embedder = localEmbedder(9, standIn, loadEnv({ EMBED_MAX_TOKENS: '' }).EMBED_MAX_TOKENS);
    expect(await embedder.embed(long, 'document')).toEqual(vectorOf(long));
    // The model gets the very text and options it got before the setting was there, uncounted.
    await until(() =>
      expect(heard).toContainEqual({
        input: long,
        run: { pooling: 'last_token', normalize: true },
      }),
    );
    expect(heard).not.toContainEqual({ counted: long });
  });
});

describe('the embedding thread', () => {
  it('embeds the text it is sent, the instruction before a query, and answers its caller', async () => {
    const embedder = localEmbedder(4, standIn);
    await embedder.warm();
    expect(embedder.ready()).toBe(true);
    const [query, document] = await Promise.all([
      embedder.embed('acme pricing', 'query'),
      embedder.embed('acme pricing', 'document'),
    ]);
    expect(query).toEqual(vectorOf(`${QUERY_PREFIX}acme pricing`));
    expect(document).toEqual(vectorOf('acme pricing'));
    await until(() =>
      expect(heard).toContainEqual({
        input: `${QUERY_PREFIX}acme pricing`,
        run: { pooling: 'last_token', normalize: true },
      }),
    );
  });

  it('puts no instruction before a query that brings its own, as the sentence of an access rule', async () => {
    const own = queryOf('Salaries: only the group People');
    expect(await localEmbedder(11, standIn).embed(own, 'query')).toEqual(vectorOf(own));
  });

  it('passes a failed inference to its caller and goes on with the same thread', async () => {
    const embedder = localEmbedder(5, standIn);
    await expect(embedder.embed('bad [throw]', 'document')).rejects.toThrow('the stand-in refused');
    expect(await embedder.embed('good', 'document')).toEqual(vectorOf('good'));
    expect(embedder.ready()).toBe(true);
    expect(loadsWith(5)).toBe(1);
  });

  it('rejects what a dead thread held, and the next call starts a new one', async () => {
    const embedder = localEmbedder(6, standIn);
    await embedder.warm();
    const dying = embedder.embed('last words [exit]', 'document');
    const queued = embedder.embed('after', 'document');
    await expect(dying).rejects.toThrow('The embedding thread ended with code 7');
    // The text queued behind it goes to a new thread, which loads the model again.
    expect(await queued).toEqual(vectorOf('after'));
    expect(embedder.ready()).toBe(true);
    await until(() => expect(loadsWith(6)).toBe(2));
  });

  it('rejects warm and the call when the model does not load, and leaves the embedder not ready', async () => {
    const missing = new URL('./fixtures/no-such-package.ts', import.meta.url).href;
    const embedder = localEmbedder(1, missing);
    await expect(embedder.warm()).rejects.toThrow();
    expect(embedder.ready()).toBe(false);
    await expect(embedder.embed('acme', 'query')).rejects.toThrow();
  });

  it('keeps a script open while it embeds, and lets it end on its own after', async () => {
    // As scripts/eval-search.ts and scripts/compare-embeddings.ts use it: nothing else holds the
    // process open while it waits for a vector, and nothing calls process.exit.
    const embed = new URL('../src/embed.ts', import.meta.url).href;
    const result = await runScript(`
      import(${JSON.stringify(embed)}).then(async ({ localEmbedder }) => {
        const embedder = localEmbedder(1, ${JSON.stringify(standIn)});
        await embedder.warm();
        console.log((await embedder.embed('acme', 'document')).length);
      });`);
    expect(result).toEqual({ code: 0, stdout: '1024\n' });
  });

  it('runs a query behind five queued documents second, not sixth', async () => {
    const embedder = localEmbedder(2, standIn);
    await embedder.warm();
    const done: string[] = [];
    const embed = (text: string, kind: 'query' | 'document') =>
      embedder.embed(text, kind).then(() => done.push(text));
    const documents = [1, 2, 3, 4, 5].map((i) => embed(`document ${i}`, 'document'));
    await Promise.all([...documents, embed('query', 'query')]);
    expect(done).toEqual([
      'document 1',
      'query',
      'document 2',
      'document 3',
      'document 4',
      'document 5',
    ]);
  });
});
