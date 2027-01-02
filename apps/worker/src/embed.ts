import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { Env } from '@onebrain/core';
import {
  createRemoteEmbedder,
  type Embedder,
  normalizeEndpoint,
  stripContext,
} from '@onebrain/domain';
import type { Reply, Request, ThreadData } from './embed-thread.ts';

export const MODEL = 'onnx-community/Qwen3-Embedding-0.6B-ONNX';
export const MODEL_ID = 'qwen3-embedding-0.6b-int8';
export const DIMENSIONS = 1024;
// The model card's format, `Instruct: {task}\nQuery:{query}`: no space after "Query:".
export const QUERY_PREFIX =
  'Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery:';
/** A query in that format already: an access rule's sentence brings its own instruction (queryOf). */
const INSTRUCTED = /^Instruct: .+\nQuery:/;

export type { Embedder };

/**
 * 1,024 numbers from chained SHA-256 of the text, L2-normalised. Downloads nothing. The fake
 * embedder drops a leading context line first (stripContext), so a file chunk embeds as its bare text.
 */
export function fakeEmbedding(text: string): number[] {
  const out: number[] = [];
  let block = createHash('sha256').update(text).digest();
  while (out.length < DIMENSIONS) {
    for (const byte of block) out.push((byte - 127.5) / 127.5);
    block = createHash('sha256').update(block).digest();
  }
  const norm = Math.hypot(...out);
  return out.map((v) => v / norm);
}

type Run = (text: string, kind: 'query' | 'document') => Promise<number[]>;
type Task = {
  text: string;
  kind: 'query' | 'document';
  resolve: (vector: number[]) => void;
  reject: (error: unknown) => void;
};

/**
 * One `run` at a time, in two lanes: a waiting query goes ahead of every waiting document, so a
 * search's query waits only for the one inference running, never behind a backfill's documents.
 */
export function laned(run: Run): Run {
  const waiting: Record<'query' | 'document', Task[]> = { query: [], document: [] };
  let busy = false;
  const next = () => {
    const task = busy ? undefined : (waiting.query.shift() ?? waiting.document.shift());
    if (!task) return;
    busy = true;
    run(task.text, task.kind)
      .then(task.resolve, task.reject)
      .finally(() => {
        busy = false;
        next();
      });
  };
  return (text, kind) =>
    new Promise((resolve, reject) => {
      waiting[kind].push({ text, kind, resolve, reject });
      next();
    });
}

/** The worker's own embedder: `warm` loads the model ahead of the first call, `ready` says it has. */
export type LocalEmbedder = Embedder & { warm(): Promise<void>; ready(): boolean };

/** The package the thread loads the model from. */
const TRANSFORMERS = '@huggingface/transformers';
type Waiter = { resolve: (vector: number[]) => void; reject: (error: unknown) => void };
type Thread = { loaded: Promise<void>; post: (input: string) => Promise<number[]> };

/**
 * Qwen3-Embedding-0.6B with its int8 ('q8') weights on onnxruntime-node's CPU binaries: last-token
 * pooling (the tokenizer appends <|endoftext|>), L2-normalised, the instruction on queries only.
 * The package caches the model under its own folder (node_modules/@huggingface/transformers/.cache)
 * unless env.cacheDir says otherwise. `threads` (EMBED_THREADS) is how many threads one inference
 * computes with; without it the runtime takes one per CPU of the host, whatever CPU quota the
 * process runs under.
 *
 * The model lives in one long-lived worker thread (embed-thread.ts), started on first use, so
 * EMBEDDINGS=fake never starts it or loads the package. Each inference is a synchronous native
 * call, about 170 ms a text: on the worker's event loop it held every other job's database round
 * trips. Texts go to the thread as messages and vectors come back under the same id. A thread that
 * dies rejects what it held, and the next call starts a new one, which loads the model again.
 * `module` is the package the thread loads; a test names a stand-in. `maxTokens` (EMBED_MAX_TOKENS)
 * is how much of a text the model reads: what one inference takes grows with the text.
 */
export function localEmbedder(
  threads?: number,
  module = TRANSFORMERS,
  maxTokens?: number,
): LocalEmbedder {
  let thread: Thread | null = null;
  let loaded = false;
  const start = (): Thread => {
    if (thread) return thread;
    const worker = new Worker(new URL('./embed-thread.ts', import.meta.url), {
      workerData: { module, model: MODEL, threads, maxTokens } satisfies ThreadData,
    });
    const waiting = new Map<number, Waiter>();
    // The thread keeps the process alive while it holds work, and an idle model does not: a local
    // script ends when its work does, and the worker's server and queue keep the worker alive.
    // Called once the listeners are on (a first 'message' listener refs the thread again) and
    // after each change to `waiting`.
    const hold = () => (waiting.size > 0 ? worker.ref() : worker.unref());
    let id = 0;
    const own: Thread = {
      // Id 0 waits for the load.
      loaded: new Promise((resolve, reject) =>
        waiting.set(0, { resolve: () => resolve(), reject }),
      ),
      post: (input) =>
        new Promise((resolve, reject) => {
          id += 1;
          waiting.set(id, { resolve, reject });
          hold();
          worker.postMessage({ id, input } satisfies Request);
        }),
    };
    // Handled here, so a thread that dies before anyone warms it raises no unhandled rejection;
    // warm() still gets the error.
    own.loaded.catch(() => undefined);
    const end = (error: Error) => {
      if (thread === own) {
        thread = null;
        loaded = false;
      }
      for (const waiter of waiting.values()) waiter.reject(error);
      waiting.clear();
    };
    worker.on('message', (reply: Reply) => {
      const key = reply === 'loaded' ? 0 : reply.id;
      const waiter = waiting.get(key);
      waiting.delete(key);
      hold();
      if (reply === 'loaded') {
        loaded = true;
        waiter?.resolve([]);
      } else if ('error' in reply) {
        waiter?.reject(new Error(reply.error));
      } else {
        waiter?.resolve(reply.vector);
      }
    });
    // A thread that throws sends 'error' and then 'exit': the second finds nothing left to reject.
    worker.on('error', end);
    worker.on('exit', (code) => end(new Error(`The embedding thread ended with code ${code}`)));
    hold(); // the load (id 0) is held until the thread says 'loaded'
    thread = own;
    return own;
  };
  const run = async (text: string, kind: 'query' | 'document') => {
    const bare = kind === 'query' && !INSTRUCTED.test(text);
    const vector = await start().post(bare ? `${QUERY_PREFIX}${text}` : text);
    if (vector.length !== DIMENSIONS) {
      throw new Error(`Expected ${DIMENSIONS} dimensions, got ${vector.length}`);
    }
    return vector;
  };
  return {
    modelId: MODEL_ID,
    // One inference at a time: the runtime already uses the cores it is given.
    embed: laned(run),
    warm: () => start().loaded,
    ready: () => loaded,
  };
}

const embedders = new Map<string, LocalEmbedder>();

type EmbedderEnv = Pick<Env, 'EMBEDDINGS'> &
  Partial<
    Pick<
      Env,
      | 'EMBED_THREADS'
      | 'EMBED_MAX_TOKENS'
      | 'EMBEDDINGS_REMOTE_URL'
      | 'EMBEDDINGS_REMOTE_MODEL'
      | 'EMBEDDINGS_REMOTE_KEY'
      | 'EMBEDDINGS_ALLOW_PRIVATE'
    >
  >;

function newEmbedder(env: EmbedderEnv): LocalEmbedder {
  const { EMBEDDINGS_REMOTE_URL: url, EMBEDDINGS_REMOTE_MODEL: model } = env;
  if (env.EMBEDDINGS === 'local') {
    return localEmbedder(env.EMBED_THREADS, TRANSFORMERS, env.EMBED_MAX_TOKENS);
  }
  const always = { warm: async () => {}, ready: () => true };
  if (env.EMBEDDINGS === 'fake') {
    return {
      modelId: 'fake',
      embed: async (text) => fakeEmbedding(stripContext(text)),
      ...always,
    };
  }
  if (!url || !model) throw new Error('EMBEDDINGS=remote needs EMBEDDINGS_REMOTE_URL');
  return {
    ...createRemoteEmbedder({
      endpoint: normalizeEndpoint(url),
      model,
      apiKey: env.EMBEDDINGS_REMOTE_KEY ?? null,
      allowPrivate: env.EMBEDDINGS_ALLOW_PRIVATE ?? false,
    }),
    ...always,
  };
}

/** One embedder per mode, shared by the server and the jobs. */
export function getEmbedder(env: EmbedderEnv): LocalEmbedder {
  let embedder = embedders.get(env.EMBEDDINGS);
  if (!embedder) {
    embedder = newEmbedder(env);
    embedders.set(env.EMBEDDINGS, embedder);
  }
  return embedder;
}
