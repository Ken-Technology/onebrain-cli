import { createHash } from 'node:crypto';
import { type Env, embedToken, log } from '@onebrain/core';
import { stripContext } from '../chunks/context.ts';
import type { Ctx } from '../types.ts';

const DIMENSIONS = 1024;

/**
 * 1,024 numbers from chained SHA-256 of the text, L2-normalised, the same for a query and a document.
 * apps/worker/src/embed.ts follows the same rule, so fake query and document vectors of one text match.
 */
export function fakeEmbedding(text: string): number[] {
  const out: number[] = [];
  let block = createHash('sha256').update(text, 'utf8').digest();
  while (out.length < DIMENSIONS) {
    for (const byte of block) out.push((byte - 127.5) / 127.5);
    block = createHash('sha256').update(block).digest();
  }
  const norm = Math.hypot(...out);
  return out.map((value) => value / norm);
}

/** `kept`: from the embedder's store, made up to 5 minutes ago, and not by the worker just now. */
type QueryVector = { embedding: number[]; modelId: string; kept?: true };

/** How many query embeddings createEmbedder keeps, and for how long (D31). */
export const QUERY_CACHE = { max: 1_000, ttlMs: 5 * 60_000 };

/**
 * Least recently used, by the Map's order. An entry is gone ttlMs after it was stored, so a changed embedding
 * model is met within that time.
 */
export function queryCache(
  max = QUERY_CACHE.max,
  ttlMs = QUERY_CACHE.ttlMs,
  now: () => number = Date.now,
) {
  const kept = new Map<string, { at: number; value: QueryVector }>();
  return {
    get(key: string): QueryVector | undefined {
      const hit = kept.get(key);
      if (!hit) return undefined;
      kept.delete(key);
      if (now() - hit.at >= ttlMs) return undefined;
      kept.set(key, hit);
      return hit.value;
    },
    set(key: string, value: QueryVector): void {
      kept.delete(key);
      kept.set(key, { at: now(), value });
      if (kept.size > max) kept.delete(kept.keys().next().value as string);
    },
    size: () => kept.size,
    clear: () => kept.clear(),
  };
}

// A digest, so the store never holds a query's text.
const cacheKey = (workspaceId: string | undefined, text: string) =>
  createHash('sha256')
    .update(`${workspaceId ?? ''}\u0000${text}`, 'utf8')
    .digest('base64');

/**
 * The API's call to the worker's POST /embed, with a time limit. Never throws: null means full-text search
 * only, as while the workspace re-embeds (409). EMBEDDINGS=fake computes in process and never touches the
 * network. Sends WORKER_EMBED_TOKEN and throws in production without one. Logs the error or status, never the
 * text or token. Keeps query embeddings only, up to 1,000 for 5 minutes, never a null, and marks one from
 * there `kept`.
 */
export function createEmbedder(env: Env, timeoutMs = 2_000): Ctx['embed'] {
  const token = embedToken(env);
  if (env.EMBEDDINGS === 'fake') {
    return async (text) => ({ embedding: fakeEmbedding(stripContext(text)), modelId: 'fake' });
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const cache = queryCache();
  return async (text, kind, workspaceId) => {
    // A repeated query skips the worker (D31); a document never comes from the store.
    const key = kind === 'query' ? cacheKey(workspaceId, text) : null;
    const hit = key ? cache.get(key) : undefined;
    if (hit) return hit;
    try {
      const response = await fetch(env.EMBED_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, kind, workspaceId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The workspace is re-embedding (409) or the worker's model is still loading (503): full text only.
      if (response.status === 409 || response.status === 503) return null;
      if (!response.ok) {
        log.warn('Embedding call failed', { status: response.status });
        return null;
      }
      const { embedding, modelId } = (await response.json()) as {
        embedding?: unknown;
        modelId?: unknown;
      };
      if (
        !Array.isArray(embedding) ||
        embedding.length !== DIMENSIONS ||
        !embedding.every((value) => typeof value === 'number') ||
        typeof modelId !== 'string'
      ) {
        log.warn('Embedding call failed', { error: 'not 1024 numbers and a model id' });
        return null;
      }
      const value = { embedding: embedding as number[], modelId };
      // Asked again it says that it was kept: its model is the workspace's of up to 5 minutes ago.
      if (key) cache.set(key, { ...value, kept: true });
      return value;
    } catch (error) {
      log.warn('Embedding call failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    }
  };
}
