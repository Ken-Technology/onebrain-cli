// DEV-32621 end to end: a session stored through createSource is found by search within 10 seconds,
// with no tick. The API's queue sends loop-source, and the worker's own handlers on a real pg-boss
// read it, extract it on a fake model endpoint, merge the memory and index it.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createQueue,
  loopSourceKey,
  type PgBoss,
  QUEUES,
  type QueueName,
  sendJob,
} from '@onebrain/core';
import { createSource, search } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type LoopFixture, loopFixture } from '../../../packages/domain/test/loop/helpers.ts';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { type JobDeps, type JobHandler, startWorkers } from '../src/work.ts';

const QUOTE = 'the Acme renewal moves from March to April';
const SESSION = `user: Any news on Acme?\nassistant: Yes, ${QUOTE}, and the tier stays Growth.\n`;
const MEMORY = 'The Acme renewal moved from March to April.';

/** An OpenAI-compatible endpoint that answers every call with one item quoting the session. */
async function startModel() {
  const m = {
    url: '',
    calls: 0,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      m.calls += 1;
      const items = [{ text: MEMORY, quote: QUOTE, kind: 'decision' }];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          model: 'fake-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify({ items }) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
    });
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
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(async () => {
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  await closeLoopDeps();
  await fx?.close();
  await model?.close();
});

/** The four queues between a stored session and a search hit, by the worker's own handlers. */
const own = {
  [QUEUES.loopSource]: jobs[QUEUES.loopSource],
  [QUEUES.loopExtract]: jobs[QUEUES.loopExtract],
  [QUEUES.loopMerge]: jobs[QUEUES.loopMerge],
  [QUEUES.chunk]: jobs[QUEUES.chunk],
};

/** The worker: these queues by these handlers, the others by one that does nothing. */
async function work(read: Partial<Record<QueueName, JobHandler>> = own): Promise<PgBoss> {
  const boss = createQueue(fx.database.workerUrl, 'worker');
  boss.on('error', () => {});
  await boss.start();
  running.push(boss);
  const deps: JobDeps = {
    db: fx.database.connect('worker'),
    keys: fx.keys,
    env: { ...fx.deps.env, DATABASE_LOOP_URL: fx.database.loopUrl },
    queue: boss,
  };
  const none: JobHandler = async () => {};
  const handlers = Object.fromEntries(
    Object.values(QUEUES).map((name) => [name, read[name] ?? none]),
  ) as Record<QueueName, JobHandler>;
  await startWorkers(boss, deps, handlers);
  return boss;
}

it('finds what a stored session taught within 10 seconds, with no tick', async () => {
  await work();
  // The API's own queue: onebrain_app sends, as POST sources does.
  const api = createQueue(fx.database.appUrl);
  api.on('error', () => {});
  await api.start();
  running.push(api);

  const started = Date.now();
  const source = await createSource({ ...fx.ctx, queue: api }, fx.asA, {
    kind: 'session',
    folder: 'clients/acme',
    content: SESSION,
  });
  const found = async () =>
    (
      await search(fx.ctx, fx.asA, {
        query: 'Acme renewal April',
        kinds: ['memory'],
        mode: 'words',
      })
    ).data;
  let hits = await found();
  while (hits.length === 0 && Date.now() - started < 10_000) {
    await sleep(100);
    hits = await found();
  }
  const took = Date.now() - started;
  console.warn(`createSource to a search hit: ${took} ms`); // console.log is muted above
  expect(hits.map((hit) => hit.title ?? hit.snippet)).toHaveLength(1);
  expect(took).toBeLessThan(10_000);
  expect(model.calls).toBe(1);

  // The one extraction is the loop-source job's: nothing ran the tick.
  const rows = await fx.admin.execute<{ state: string }>(
    sql`select state from extractions where source_item_id = ${source.id}`,
  );
  expect(rows).toEqual([{ state: 'done' }]);
}, 30_000);

it('takes 20 arrivals in one fetch, and one that fails neither fails nor repeats the others', async () => {
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  const api = createQueue(fx.database.appUrl);
  api.on('error', () => {});
  await api.start();
  running.push(api);
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    const sourceId = await fx.addSource(`user: arrival ${i}`);
    const job = { workspaceId: fx.kenso, sourceId };
    await sendJob(api, QUEUES.loopSource, job, { singletonKey: loopSourceKey(job) });
    ids.push(sourceId);
  }
  const bad = ids[7] as string;
  const ran: string[] = [];
  await work({
    [QUEUES.loopSource]: async (deps, payload, ...rest) => {
      const { sourceId } = payload as { sourceId: string };
      ran.push(sourceId);
      if (sourceId === bad) throw new Error('boom');
      await own[QUEUES.loopSource](deps, payload, ...rest);
    },
  });
  const settled = () => fx.sql<{ source: string; state: string; started: string }[]>`
    select data->>'sourceId' as source, state, started_on::text as started from pgboss.job
    where name = ${QUEUES.loopSource} and data->>'sourceId' = any(${ids})
      and state not in ('created', 'active')`;
  let rows = await settled();
  for (let waited = 0; rows.length < 20 && waited < 20_000; waited += 100) {
    await sleep(100);
    rows = await settled();
  }
  expect(rows).toHaveLength(20);
  expect(new Set(rows.map((row) => row.started)).size).toBe(1); // one fetch
  expect(rows.filter((row) => row.state !== 'completed')).toMatchObject([
    { source: bad, state: 'retry' },
  ]);
  expect([...ran].sort()).toEqual([...ids].sort()); // each ran once
  const made = await fx.sql<{ source: string }[]>`
    select source_item_id as source from extractions where source_item_id = any(${ids})`;
  expect(made.map((row) => row.source).sort()).toEqual(ids.filter((id) => id !== bad).sort());
}, 30_000);
