// DEV-36092: the acceptance files share one worker on the built image, and script the answers of its one
// model. A job that this worker starts by itself, and that asks the model, takes the answer that a file
// scripted for a step of its own. So the stack takes those schedules out before a file begins (attachStack in
// acceptance/helpers.ts). Here with the real worker, in a process of its own as in the image, and the list of
// what is left: a new schedule fails this test until somebody has said whether its job asks the model.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QUEUES } from '@onebrain/core';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFakeModel } from '../../../packages/domain/test/models/fake-model.ts';
import { type FakeModel, type Stack, startStack } from './acceptance/helpers.ts';

/** What the image's worker goes on doing by itself while a file runs: none of it asks a model. */
const ASK_NO_MODEL = [
  QUEUES.memoryCounts,
  QUEUES.messageWake, // every minute: it calls the webhooks of agents, and no model (DEV-34829)
  QUEUES.purgeDeleted,
  QUEUES.rebuildIndex, // every 15 minutes, and once a day
  QUEUES.transcriptExpire,
  QUEUES.transcriptsMove,
  QUEUES.transcriptsSweep,
  QUEUES.wordsSettle, // every minute: one statement on the indexes of words (DEV-35179)
];

let database: TestDatabase;
let model: FakeModel;
let worker: ChildProcess | undefined;
let stack: Stack | undefined;
let dir = '';

beforeAll(async () => {
  database = await createTestDatabase();
  model = await startFakeModel();
  dir = mkdtempSync(join(tmpdir(), 'onebrain-schedules-'));
  writeFileSync(join(dir, 'kek.key'), randomBytes(32).toString('base64'));
});
afterAll(async () => {
  if (worker && worker.exitCode === null) {
    const gone = once(worker, 'exit');
    worker.kill('SIGKILL');
    await gone;
  }
  await stack?.stop();
  await model?.stop();
  await database?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Starts the worker as boot-image.sh does, and waits until it has written its schedules. */
async function startWorker(): Promise<void> {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as { port: number };
  free.close();
  await once(free, 'close');
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../worker/src/index.ts', import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        DATABASE_WORKER_URL: database.workerUrl,
        ONEBRAIN_KEK_FILE: join(dir, 'kek.key'),
        EMBEDDINGS: 'fake',
        WORKER_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  worker = child;
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`the worker ended (${code}): ${output}`)));
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('Worker started')) resolve();
    });
  });
}

it('leaves the image’s worker no schedule whose job asks the model that a file scripts', async () => {
  await startWorker();
  // Every schedule the worker writes, before the stack takes some out.
  const written = await database.connect('admin').$client`
    select name, key, cron, data from pgboss.schedule order by name, key`;
  expect(written.map(({ name, key, cron, data }) => [name, key, cron, data])).toEqual([
    ['audit-anchor', '', '0 2 * * *', {}],
    ['chunk-context', '', '35 * * * *', {}],
    ['dream-tick', '', '20 * * * *', {}],
    ['folder-profiles', '', '15 */6 * * *', {}],
    ['loop-batch', '', '*/10 * * * *', {}],
    ['loop-settle', '', '*/5 * * * *', {}],
    ['loop-tick', '', '*/5 * * * *', {}],
    ['memory-counts', '', '*/5 * * * *', {}],
    ['message-check-board', '', '* * * * *', {}],
    ['message-summary-tick', '', '* * * * *', {}],
    ['message-wake', '', '* * * * *', {}],
    ['originals-sweep', '', '45 2 * * *', {}],
    ['purge-deleted', '', '15 2 * * *', {}],
    ['rebuild-index', '', '*/15 * * * *', { sweep: true }],
    ['rebuild-index', 'full', '5 1 * * *', { sweep: true, full: true }],
    ['transcript-expire', '', '30 5 * * *', {}],
    ['transcripts-move', '', '* * * * *', {}],
    ['transcripts-sweep', '', '50 2 * * *', {}],
    ['usage-rollup', '', '*/5 * * * *', {}],
    ['verifier-calibrate', '', '50 * * * *', {}],
    ['words-settle', '', '* * * * *', {}],
  ]);
  Object.assign(process.env, {
    ONEBRAIN_ACCEPTANCE_API_URL: 'http://127.0.0.1:9', // nothing here calls it, nor the issuer
    ONEBRAIN_ACCEPTANCE_ISSUER_URL: 'http://127.0.0.1:9',
    ONEBRAIN_ACCEPTANCE_MODEL_URL: model.url,
    ONEBRAIN_ACCEPTANCE_WORKER_URL: database.workerUrl,
    ONEBRAIN_ACCEPTANCE_LOOP_URL: database.loopUrl,
    DATABASE_URL: database.url,
    DATABASE_APP_URL: database.appUrl,
    ONEBRAIN_KEK_FILE: join(dir, 'kek.key'),
  });
  stack = await startStack();
  const left = await stack.adminSql`select distinct name from pgboss.schedule order by name`;
  expect(left.map(({ name }) => name)).toEqual([...ASK_NO_MODEL].sort());
}, 90_000);
