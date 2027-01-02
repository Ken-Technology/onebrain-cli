// The jobs the worker stopped running (DEV-32597, DEV-39568): the real worker, index.ts in a process of
// its own, started on a database an older worker left behind.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQueue, type PgBoss, QUEUES, sendJob } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

// The schedules as the last worker that ran these jobs wrote them.
const OLD = [
  [QUEUES.activityRollup, '*/15 * * * *'],
  [QUEUES.qualityJudge, '10 4 * * *'],
  [QUEUES.qualityRollup, '40 4 * * *'],
  [QUEUES.digestEmail, '0 7 * * 1'],
  [QUEUES.recompress, '* * * * *'],
] as const;
const NAMES = OLD.map(([name]) => name).sort();

let database: TestDatabase;
let admin: Db;
let old: PgBoss;
let dir = '';
let worker: ChildProcess | undefined;
let output = '';

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  old = createQueue(database.workerUrl);
  old.on('error', () => {});
  await old.start();
  dir = mkdtempSync(join(tmpdir(), 'onebrain-retired-'));
  writeFileSync(join(dir, 'kek.key'), randomBytes(32).toString('base64'));
});
afterAll(async () => {
  if (worker && worker.exitCode === null) {
    const gone = once(worker, 'exit');
    worker.kill('SIGKILL');
    await gone;
  }
  await old?.stop({ graceful: false });
  await database?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A port nothing listens on now, for the worker's /embed. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
}

/** Starts index.ts and waits for its last start-up line. */
async function startWorker(): Promise<void> {
  worker = spawn(process.execPath, [fileURLToPath(new URL('../src/index.ts', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      DATABASE_WORKER_URL: database.workerUrl,
      ONEBRAIN_KEK_FILE: join(dir, 'kek.key'),
      EMBEDDINGS: 'fake',
      WORKER_PORT: String(await freePort()),
      // The way back from DEV-35560, which the start line has to show (the last test here).
      CHUNK_SETS: 'false',
      // Left on a server from when the worker sent mail, two of them with values it once refused.
      ONEBRAIN_MAIL_FROM: 'One Brain <digest@example.com>',
      ONEBRAIN_SMTP_URL: 'https://mail.example.com',
      ONEBRAIN_CIO_APP_API_KEY: 'left-over',
      ONEBRAIN_CIO_REGION: 'ap',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [worker.stdout, worker.stderr]) {
    stream?.on('data', (chunk) => {
      output += chunk;
    });
  }
  await until(async () => {
    if (worker?.exitCode !== null) throw new Error(`The worker did not start: ${output}`);
    return output.includes('Worker started');
  });
}

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let waited = 0; waited < 40_000; waited += 100) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Never happened. The worker said: ${output}`);
}

const scheduled = async () =>
  (await admin.execute<{ name: string }>(sql`select name from pgboss.schedule`)).map(
    (row) => row.name,
  );
const states = async () =>
  (
    await admin.execute<{ name: string; state: string }>(sql`
      select name, state from pgboss.job
       where name in ('activity-rollup', 'digest-email', 'quality-judge', 'quality-rollup', 'recompress')
       order by name`)
  ).map((row) => ({ ...row }));

it('takes their old schedules out of the database, and ends a job of each that still waits', async () => {
  for (const [name, cron] of OLD) {
    await old.schedule(name, cron, {});
    await sendJob(old, name, {});
  }
  expect((await scheduled()).sort()).toEqual(NAMES);
  expect(await states()).toEqual(NAMES.map((name) => ({ name, state: 'created' })));

  await startWorker();

  const left = await scheduled();
  expect(left.filter((name) => (NAMES as string[]).includes(name))).toEqual([]);
  expect(left).toContain(QUEUES.usageRollup); // the counting the brief and the ranking read
  // The start itself may have sent one more from an old row before it took the row out.
  await until(async () => (await states()).every((job) => job.state === 'completed'));
  expect([...new Set((await states()).map((job) => job.name))]).toEqual(NAMES);
}, 90_000);

// What an operator reads to see how the chunk queue is read, after a change of worker.env.
it('says in its start line how it reads the chunk queue, CHUNK_SETS among it', () => {
  const line = output.split('\n').find((one) => one.includes('"message":"Worker started"'));
  expect(JSON.parse(line ?? '{}')).toMatchObject({
    chunkConcurrency: 1,
    embedFillConcurrency: 1,
    chunkSets: false,
  });
});
