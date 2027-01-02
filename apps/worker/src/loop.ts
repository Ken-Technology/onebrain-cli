import { log } from '@onebrain/core';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { embedderFor, type LoopDeps, providerFor, thresholds } from '@onebrain/domain';
import { getEmbedder } from './embed.ts';
import type { JobHandler } from './work.ts';

// One onebrain_loop pool per DATABASE_LOOP_URL, opened on first use. The loop's handlers are the
// only code that opens this connection.
const pools = new Map<string, Db>();
// When this worker's tick last scanned all of a workspace's sources for those with no extraction (LoopDeps).
const extractionScans = new Map<string, number>();
// And when it last read all the memories that wait for their check.
const checkScans = new Map<string, number>();
let saidOff = false;

/**
 * What a loop job works with, or null when this server has no DATABASE_LOOP_URL: the loop is off
 * here, and every loop handler returns at once. `db` logs in as onebrain_loop. Jobs are sent
 * through the worker's queue, because the loop role has no grant on pgboss. The embedder is the
 * workspace's, read on the worker's own connection as the chunk job reads it.
 */
export function getLoopDeps(deps: Parameters<JobHandler>[0]): LoopDeps | null {
  const url = deps.env.DATABASE_LOOP_URL;
  if (!url) {
    if (!saidOff) log.info('The loop is off on this server: DATABASE_LOOP_URL is not set');
    saidOff = true;
    return null;
  }
  const { queue } = deps;
  if (!queue) throw new Error('A loop job sends jobs: it needs the queue');
  let db = pools.get(url);
  if (!db) {
    db = createDb(url, { max: 4 });
    pools.set(url, db);
  }
  const timeoutMs = thresholds(deps.env).callTimeoutMs;
  return {
    db,
    keys: deps.keys,
    env: deps.env,
    queue,
    embedder: async (workspaceId) =>
      (await embedderFor(deps, workspaceId, getEmbedder(deps.env))).embedder,
    provider: (endpoint, key) =>
      providerFor(endpoint, key, { timeoutMs, allowPrivate: deps.env.MODEL_ALLOW_PRIVATE }),
    now: () => new Date(),
    extractionScans,
    checkScans,
    ...(deps.transcripts ? { transcripts: deps.transcripts } : {}),
  };
}

/** Closes every loop pool and forgets the scans: the worker's shutdown, and tests. */
export async function closeLoopDeps(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  extractionScans.clear();
  checkScans.clear();
  await Promise.all(open.map((db) => closeDb(db)));
}
