// DEV-33773 end to end, and how long it takes: messages to a teammate's agent while an access rule is
// active. The API's queue sends message-check, and the worker's own handler on a real pg-boss asks a
// model that takes a second, and delivers. The time is from the send to the NOTIFY of the receiver's
// line. The aim is 2 seconds for 95 of 100, which a quiet machine meets and the test prints. What it holds
// on any machine: no message waits behind the model's calls for the others (DEV-35565).
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueue, type PgBoss, QUEUES, type QueueName } from '@onebrain/core';
import { putSession, sendMessage, takeMessages } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { numbers } from '../../../packages/domain/test/helpers.ts';
import { type LoopFixture, loopFixture } from '../../../packages/domain/test/loop/helpers.ts';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { type JobDeps, type JobHandler, startWorkers } from '../src/work.ts';

const MESSAGES = 20;
const MODEL_MS = 1_000;

/** An OpenAI-compatible endpoint: after `ms` it says of every text that no rule covers it. */
async function startModel() {
  const m = {
    url: '',
    calls: 0,
    ms: () => MODEL_MS,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    m.calls += 1;
    await sleep(m.ms());
    const texts = [...body.matchAll(/<text n=\\"(\d+)\\">/g)];
    const answers = texts.map(([, n]) => ({ n: Number(n), rules: [], unsure: false }));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'fake-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: JSON.stringify({ answers }) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  m.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return m;
}

let model: Awaited<ReturnType<typeof startModel>>;
let fx: LoopFixture;
/** The API's own queue: onebrain_app sends, as POST agent-messages does. */
let api: LoopFixture['ctx'];
type Agent = { address: string; id: string };
let from: Agent;
const receivers: Agent[] = [];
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
  await fx.admin.execute(sql`update workspaces set agent_messages = true`);
  await addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'What people earn', principalIds: [fx.b] },
  );
  const agent = async (by: typeof fx.asA, session: string) => {
    const { address } = await putSession(fx.ctx, by, {
      harness: 'claude-code',
      session,
      state: 'working',
    });
    const [row] = await fx.admin.execute<{ id: string }>(
      sql`select id from agent_sessions where address = ${address}`,
    );
    return { address, id: row?.id as string };
  };
  from = await agent(fx.asA, 'sender');
  for (let i = 0; i < MESSAGES; i += 1) receivers.push(await agent(fx.asB, `receiver-${i}`));

  const worker = await start(createQueue(fx.database.workerUrl, 'worker'));
  const deps: JobDeps = {
    db: fx.database.connect('worker'),
    keys: fx.keys,
    env: { ...fx.deps.env, DATABASE_LOOP_URL: fx.database.loopUrl },
    queue: worker,
  };
  const none: JobHandler = async () => {};
  const handlers = Object.fromEntries(
    Object.values(QUEUES).map((name) => [name, name === QUEUES.messageCheck ? jobs[name] : none]),
  ) as Record<QueueName, JobHandler>;
  await startWorkers(worker, deps, handlers);
  api = { ...fx.ctx, queue: await start(createQueue(fx.database.appUrl)) };
}, 120_000);
afterAll(async () => {
  for (const boss of running.splice(0)) await boss.stop({ graceful: false });
  await closeLoopDeps();
  await fx?.close();
  await model?.close();
});

const start = async (boss: PgBoss) => {
  boss.on('error', () => {});
  await boss.start();
  running.push(boss);
  return boss;
};

it('delivers a message to a teammate in about 2 seconds while a rule is active', async () => {
  const heard = new Map<string, number>();
  const line = await fx.ctx.db.$client.listen('agent_messages', (said) => {
    heard.set(said.split(':')[1] as string, performance.now());
  });
  const sentAt = new Map<string, number>();
  const sends = receivers.map(async ({ id, address }, i) => {
    await sleep(i * 100);
    sentAt.set(id, performance.now());
    const text = `Test ${i} passes`;
    const [sent] = await sendMessage(api, fx.asA, { from: from.address, to: address, text });
    expect(sent?.state).toBe('checking');
  });
  await Promise.all(sends);
  await expect.poll(() => heard.size, { timeout: 20_000, interval: 50 }).toBe(MESSAGES);
  await line.unlisten();

  const took = receivers
    .map(({ id }) => Math.round((heard.get(id) ?? Number.NaN) - (sentAt.get(id) ?? 0)))
    .sort((one, other) => one - other);
  const at = (share: number) => took[Math.ceil(share * MESSAGES) - 1] as number;
  // Not console.warn: vitest shows that of a failed test only.
  process.stderr.write(
    `A message to a teammate with a rule and a model of ${MODEL_MS} ms, ${MESSAGES} sends 100 ms ` +
      `apart: fastest ${at(1 / MESSAGES)} ms, median ${at(0.5)} ms, 95th ${at(0.95)} ms, ` +
      `slowest ${at(1)} ms, ${model.calls} calls\n`,
  );
  // Against the fastest of the same run, which waited for no other message: one look of a reader, one
  // call of the model and its write, at this machine's pace. Three jobs of a workspace run at once, so a
  // message waits for one of them at most before its own: the 95th took 1.2 to 1.6 times the fastest in
  // 22 runs, also on a machine so busy that it took 4.7 seconds. With one job at a time and four messages
  // a job it took 3.2 and 3.3 times, and with two a job not all 20 came in the 20 seconds above.
  // Seconds tell less (DEV-35565): a bound of 3 failed 5 of CI's 268 jobs at 3.1 to 3.9, where a quiet
  // machine takes 3.5 with the readers DEV-33773 replaced (one, with a look every 2 seconds). Those
  // message-check.test.ts holds, by the queue's options.
  expect(at(0.95)).toBeLessThan(3 * at(1 / MESSAGES));
  const [last] = receivers.slice(-1) as [(typeof receivers)[number]];
  expect(await takeMessages(fx.ctx, fx.asB, last.address)).toMatchObject([
    { kind: 'note', show: expect.stringContaining(`Test ${MESSAGES - 1} passes`) },
  ]);
}, 60_000);

/** Waits until every message sent so far has its verdict. */
async function allChecked(): Promise<void> {
  const waiting = () =>
    fx.admin.execute(sql`select 1 from agent_messages where state = 'checking' limit 1`);
  await expect.poll(waiting, { timeout: 20_000, interval: 20 }).toHaveLength(0);
}

/** Sends a message to each of the first `n` receivers, each after its own `wait`, and counts the model's calls. */
async function callsOf(n: number, wait: (i: number) => number): Promise<number> {
  const before = model.calls;
  const sends = receivers.slice(0, n).map(async ({ address }, i) => {
    await sleep(wait(i));
    await sendMessage(api, fx.asA, { from: from.address, to: address, text: `Test ${i} passes` });
  });
  await Promise.all(sends);
  await allChecked();
  return model.calls - before;
}

it('asks the model no more often for a burst than when its readers polled every half second', async () => {
  const random = numbers(38_898);
  const apart = (i: number) => i * 100;
  const [few, many] = [[] as number[], [] as number[]];
  for (let burst = 0; burst < 16; burst += 1) {
    await sleep(500 * random()); // at another moment of a reader's half second each time
    few.push(await callsOf(3, apart));
  }
  for (let burst = 0; burst < 5; burst += 1) {
    // First checks of uneven length: readers that poll drift apart over them, as in use.
    model.ms = () => 300 + 1_200 * random();
    await callsOf(4, () => 1_000 * random());
    model.ms = () => MODEL_MS;
    many.push(await callsOf(MESSAGES, apart));
  }
  const sum = (calls: number[]) => calls.reduce((one, other) => one + other, 0);
  process.stderr.write(
    `Calls for 3 messages 100 ms apart: ${few.join(' ')}; for ${MESSAGES}: ${many.join(' ')}\n`,
  );
  // While the readers polled every half second (main before DEV-38898, seven runs) this test counted 29
  // to 34 calls for the 16 bursts of 3, and 5 to 7 for each burst of 20. Now it is 19 to 24, and 6 or 7.
  // The bursts of 3 tell the two apart: the bound is the fewest that polling made, and readers that
  // fetch at each insert make 48. The bursts of 20 are level with polling, and a machine that is slow to
  // send them spreads them over more calls, so their bound has room: it fails when they share no more.
  expect(sum(few)).toBeLessThanOrEqual(29);
  expect(Math.max(...many)).toBeLessThanOrEqual(10);
}, 180_000);
