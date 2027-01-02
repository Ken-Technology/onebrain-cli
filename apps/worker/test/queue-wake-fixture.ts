// A worker's pg-boss for queue-wake.test.ts and queue-listen.test.ts, on a database of the file's own,
// with every statement it sends written down.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueue, loadEnv, type PgBoss, QUEUES, type QueueName, sendJob } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { LocalKeyStore } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { DUE_QUEUES, setNotify } from '../src/pickup.ts';
import { type JobDeps, type JobHandler, startWorkers, workOptions } from '../src/work.ts';

export let database: TestDatabase;
export let admin: Db;
export let sender: PgBoss;
export const running: PgBoss[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  // As a worker that started before the API: a sender reads which queues notify once a minute.
  await setNotify((await open()).boss, 'notify');
  sender = createQueue(database.appUrl); // as the API sends
  sender.on('error', () => {});
  await sender.start();
});
afterEach(async () => {
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  await admin.execute(sql`delete from pgboss.job`);
});
afterAll(async () => {
  await sender?.stop({ graceful: false });
  await database?.drop();
});

/** The queue a statement fetches from, when it is a fetch. */
export const fetched = (text: string) =>
  /SKIP LOCKED/.test(text) ? /j\.name = '([^']+)'/.exec(text)?.[1] : undefined;
export const isLook = (text: string) => text === DUE_QUEUES;
export const READERS = Object.values(workOptions(loadEnv({}))).reduce(
  (sum, options) => sum + (options.localConcurrency ?? 1),
  0,
);

export type Opened = { boss: PgBoss; sent: string[] };
const sentAt = new WeakMap<string[], number[]>();
/** When each statement of `sent` went out, on the clock that never goes back. */
export const timesOf = (sent: string[]): number[] => sentAt.get(sent) ?? [];
/** What the look for due jobs gets in a test: its answer, no job ever (`blind`), an error, or nothing. */
type Look = 'answers' | 'blind' | 'fails' | 'hangs';

/**
 * A pg-boss as the worker opens it, with every statement it sends from now on written to `sent`.
 * Each fetch takes `slowFetchMs` longer, as from a busy database.
 */
export async function open(look: Look = 'answers', slowFetchMs = 0): Promise<Opened> {
  const boss = createQueue(database.workerUrl, 'worker');
  boss.on('error', () => {});
  await boss.start();
  running.push(boss);
  const sent: string[] = [];
  const times: number[] = [];
  sentAt.set(sent, times);
  const db = boss.getDb();
  const send = db.executeSql.bind(db);
  db.executeSql = (text, values) => {
    sent.push(text);
    times.push(performance.now());
    if (look === 'blind' && isLook(text)) return Promise.resolve({ rows: [] });
    if (look === 'fails' && isLook(text)) return Promise.reject(new Error('no look'));
    if (look === 'hangs' && isLook(text)) return new Promise(() => {});
    if (slowFetchMs > 0 && fetched(text)) return sleep(slowFetchMs).then(() => send(text, values));
    return send(text, values);
  };
  return { boss, sent };
}

/** A worker reading every queue, with `handlers` for some. Answers once every reader has fetched. */
export async function work(
  handlers: Partial<Record<QueueName, JobHandler>> = {},
  { look = 'answers', opened, pickup = 'notify', settings = {} }: WorkOf = {},
): Promise<string[]> {
  const { boss, sent } = opened ?? (await open(look));
  const deps: JobDeps = {
    db: database.connect('worker'),
    keys: new LocalKeyStore('/unused'),
    env: loadEnv({ EMBEDDINGS: 'fake', JOB_PICKUP: pickup, ...settings }),
    queue: boss,
  };
  const all = {
    ...Object.fromEntries(Object.values(QUEUES).map((name) => [name, async () => {}])),
    ...handlers,
  } as Record<QueueName, JobHandler>;
  await startWorkers(boss, deps, all);
  await allFetched(sent);
  return sent;
}
type WorkOf = {
  look?: Look;
  opened?: Opened;
  pickup?: 'notify' | 'poll';
  /** Over the worker's env. */
  settings?: Record<string, string>;
};
export const allFetched = (sent: string[]) =>
  until(() => sent.filter((text) => QUEUE_NAMES.has(fetched(text) ?? '')).length >= READERS);
export const QUEUE_NAMES = new Set<string>(Object.values(QUEUES));

export async function until(done: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  for (let waited = 0; waited < ms; waited += 20) {
    if (await done()) return;
    await sleep(20);
  }
  throw new Error('It never happened');
}
export const states = async (name: QueueName) =>
  (
    await admin.execute<{ state: string; late: number }>(sql`
      select state, extract(epoch from started_on - start_after)::float8 as late
        from pgboss.job where name = ${name} order by created_on, id`)
  ).map((row) => ({ ...row }));
export const folderJob = () => ({ workspaceId: randomUUID(), runId: randomUUID() });
export const memoryJob = () => ({
  workspaceId: randomUUID(),
  ownerKind: 'memory' as const,
  ownerId: randomUUID(),
});

/** Queues `n` checks that wait for the reader before it is there, so no NOTIFY tells of them. */
export async function backlogOfChecks(n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    const job = { workspaceId: randomUUID(), memoryId: randomUUID() };
    await sendJob(sender, QUEUES.memoryVerify, job, { singletonKey: job.memoryId });
  }
}
