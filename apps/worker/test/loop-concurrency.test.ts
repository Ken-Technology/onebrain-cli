// LOOP_CONCURRENCY end to end: the tick's loop-extract jobs on a real pg-boss, read by the worker's
// own handler on its own loop connection, calling a model endpoint over HTTP. The endpoint holds
// its answers, so the test sees how many calls are out at once.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueue, type PgBoss, QUEUES, type QueueName } from '@onebrain/core';
import { queueExtractions } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type LoopFixture, loopFixture } from '../../../packages/domain/test/loop/helpers.ts';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { type JobDeps, type JobHandler, startWorkers } from '../src/work.ts';

/** An OpenAI-compatible endpoint that answers `{ items: [] }`, and only once the test opens it. */
async function startModel() {
  const m = {
    url: '',
    calls: 0,
    inFlight: 0,
    most: 0, // the most calls that were out at once
    held: true,
    waiting: [] as (() => void)[],
    /** Answers the calls that are out, and every later one after 30 ms. */
    open() {
      m.held = false;
      for (const go of m.waiting.splice(0)) go();
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
  const server = createServer(async (request, response) => {
    const body = JSON.parse((await buffer(request)).toString()) as { model: string };
    m.calls += 1;
    m.inFlight += 1;
    m.most = Math.max(m.most, m.inFlight);
    if (m.held) await new Promise<void>((go) => m.waiting.push(go));
    else await sleep(30);
    m.inFlight -= 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: body.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"items":[]}' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  m.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return m;
}

let model: Awaited<ReturnType<typeof startModel>>;
let fx: LoopFixture;
const running: PgBoss[] = [];

beforeAll(async () => {
  model = await startModel();
  const endpoint = (name: string) => ({
    name,
    url: model.url,
    shape: 'openai',
    model: 'fake-model',
    keyEnv: 'FAKE_MODEL_KEY', // the fixture sets it
    batch: 'none',
    prices: { input: 1, cachedInput: 0.5, output: 2 },
  });
  fx = await loopFixture({
    env: { MODEL_ENDPOINTS: JSON.stringify([endpoint('fake'), endpoint('fake-two')]) },
  });
});
afterEach(async () => {
  model.open();
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  await closeLoopDeps();
  await fx.admin.execute(sql`delete from pgboss.job`);
  await fx.admin.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`delete from model_usage where workspace_id = ${fx.kenso}`);
  Object.assign(model, { calls: 0, inFlight: 0, most: 0, held: true });
});
afterAll(async () => {
  await fx?.close();
  await model?.close();
});

/** The worker: every queue read as the worker reads it, loop-extract by its own handler. */
async function work(concurrency?: number): Promise<PgBoss> {
  const boss = createQueue(fx.database.workerUrl, 'worker');
  boss.on('error', () => {});
  await boss.start();
  running.push(boss);
  const deps: JobDeps = {
    db: fx.database.connect('worker'),
    keys: fx.keys,
    env: {
      ...fx.deps.env,
      DATABASE_LOOP_URL: fx.database.loopUrl,
      ...(concurrency ? { LOOP_CONCURRENCY: concurrency } : {}),
    },
    queue: boss,
  };
  const none: JobHandler = async () => {};
  const handlers = {
    ...Object.fromEntries(Object.values(QUEUES).map((name) => [name, none])),
    [QUEUES.loopExtract]: jobs[QUEUES.loopExtract],
  } as Record<QueueName, JobHandler>;
  await startWorkers(boss, deps, handlers);
  return boss;
}

/** `count` sessions, and the tick's first step on the real queue: one loop-extract job for each. */
async function queue(boss: PgBoss, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await fx.addSource(`user: hello ${i}\nassistant: nothing new.`);
  await queueExtractions({ ...fx.deps, queue: boss }, await fx.state());
}
const states = async () =>
  (
    await fx.admin.execute<{ state: string }>(
      sql`select state from extractions where workspace_id = ${fx.kenso}`,
    )
  ).map((row) => row.state);
const usageRows = async () =>
  Number(
    (
      await fx.one<{ n: string }>(
        sql`select count(*) as n from model_usage where workspace_id = ${fx.kenso}`,
      )
    ).n,
  );
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let waited = 0; !(await done()); waited += 50) {
    if (waited > 40_000) throw new Error('It never happened');
    await sleep(50);
  }
}

it('has LOOP_CONCURRENCY extract calls out at once and never one more, and sends each window once', async () => {
  const boss = await work(3);
  await queue(boss, 8);

  await until(() => model.inFlight === 3);
  // Longer than a reader's 2 seconds between fetches: five jobs wait, and no fourth call goes out.
  await sleep(3_000);
  expect([model.inFlight, model.calls]).toEqual([3, 3]);

  model.open();
  await until(async () => (await states()).every((state) => state === 'done'));
  expect(await states()).toHaveLength(8);
  expect(model.most).toBe(3);
  expect(model.calls).toBe(8);
  expect(await usageRows()).toBe(8); // each call counted once
}, 60_000);

it('has one extract call out at a time while LOOP_CONCURRENCY is unset', async () => {
  const boss = await work();
  await queue(boss, 3);

  await until(() => model.inFlight === 1);
  await sleep(3_000);
  expect([model.inFlight, model.calls]).toEqual([1, 1]);

  model.open();
  await until(async () => (await states()).every((state) => state === 'done'));
  expect(model.most).toBe(1);
  expect(model.calls).toBe(3);
  expect(await usageRows()).toBe(3);
}, 60_000);
