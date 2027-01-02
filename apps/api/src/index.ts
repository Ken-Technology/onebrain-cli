import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createQueue, loadEnv, log, openStores, requireSetting } from '@onebrain/core';
import { closeDb, createDb } from '@onebrain/db';
import {
  type Ctx,
  createEmbedder,
  keyStoreMismatch,
  MAX_LONG_JOBS,
  openKeyStore,
} from '@onebrain/domain';
import { createApp, openApiInfo, SERVER_OPTIONS } from './app.ts';
import { createOidcIdentityProvider } from './auth.ts';
import { drainer, staysOpen, stopApi } from './drain.ts';

const env = loadEnv();
const url = requireSetting(env, 'DATABASE_APP_URL');
const db = createDb(url);
// Export and audit verify hold a connection for minutes to hours: their own pool, same role, so
// they never take one of db's 10 (DEV-17150). One connection per long job that may run
// (MAX_LONG_JOBS), so none waits for one; a fourth answers 503 busy at once. Two exports at most
// (MAX_EXPORTS) leave a third for a verify. A workspace delete runs in the worker (DEV-17155).
const longDb = createDb(url, { max: MAX_LONG_JOBS, name: 'long' });
const keys = await openKeyStore(env);
// The wrong key file fails the start, instead of every content request after a green deploy.
const mismatch = await keyStoreMismatch(db, keys);
if (mismatch) {
  log.error(mismatch);
  process.exit(1);
}
const queue = createQueue(url);
queue.on('error', (error) => log.error('Queue error', { name: error.name }));
await queue.start();

// Each store as FILE_STORE chooses it (stores.ts). On local, ORIGINALS_DIR unset or unusable is one
// warning and no store, and the originals routes answer 404: never a failed start.
const { originals: files, transcripts, anchors } = await openStores(env);
const ctx: Ctx = {
  db,
  longDb,
  queue,
  keys,
  identity: createOidcIdentityProvider(env),
  embed: createEmbedder(env),
  env,
  ...(files ? { files } : {}),
  ...(transcripts ? { transcripts } : {}),
  ...(anchors ? { anchors } : {}),
};
const app = createApp({ ctx });
app.doc31('/openapi.json', openApiInfo);

// A request that has not arrived whole in REQUEST_TIMEOUT_MS is cut off: an upload holds its
// bytes that long at most (DEV-17724).
const server = serve(
  {
    fetch: app.fetch,
    port: env.PORT,
    ...(env.LISTEN_HOST ? { hostname: env.LISTEN_HOST } : {}),
    serverOptions: SERVER_OPTIONS,
  },
  (info) => {
    log.info('API listening', { port: info.port });
  },
);

// With API_DRAIN_MS=0 nothing of the stop below is set up: the server is as it was before DEV-35560.
const drain = env.API_DRAIN_MS > 0 ? drainer(server as Server, staysOpen) : undefined;

/**
 * The whole stop, once the API is told to (a deploy stops it every time, DEV-35560). First the
 * requests in flight get API_DRAIN_MS, 4 seconds unless set lower, to be answered. No new
 * connection is taken meanwhile, and no request on a connection whose answers are out, so a longer
 * wait is also a longer time with no API. An agent's message line is ended at once. Then the queue
 * stops and the pools close, which waits up to 5 seconds more for a statement that still runs
 * (closeDb): a write that ends in that time is stored and answered. Docker kills the container 10
 * seconds after the signal (the Compose files set no other time for it), so the API exits at 6
 * whatever is still open, where the stop from before, with such a statement, ended. The exit cuts
 * what is not answered by then: an export or a slow upload, as soon as the pools are closed.
 */
const STOP_MS = 6_000;

async function shutdown(signal: string): Promise<void> {
  log.info('Shutting down', { signal });
  const how = await stopApi({
    server,
    drain,
    drainMs: env.API_DRAIN_MS,
    stopMs: STOP_MS,
    queue,
    closePools: () => Promise.all([closeDb(db), closeDb(longDb)]),
  });
  if (how === 'cut') log.warn('Stopped with the queue or a pool still open', { afterMs: STOP_MS });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
