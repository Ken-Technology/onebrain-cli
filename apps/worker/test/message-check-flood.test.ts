// DEV-33773, the review's finding 4: one workspace sends many messages to a teammate's agent while an
// access rule is active. How long does one message in another workspace wait behind them? A real
// pg-boss, the worker's own handler and its four readers, a model that answers in 100 ms. The
// review saw 27 seconds behind 240 notes, when each note had a job of its own.
// MESSAGE_FLOOD=1000 runs it with a thousand.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueue, type PgBoss, QUEUES, type QueueName } from '@onebrain/core';
import { putSession, sendMessage } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { putLoopSettings } from '../../../packages/domain/src/loop/settings.ts';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type LoopFixture, loopFixture } from '../../../packages/domain/test/loop/helpers.ts';
import { jobs } from '../src/jobs/index.ts';
import { closeLoopDeps } from '../src/loop.ts';
import { type JobDeps, type JobHandler, startWorkers } from '../src/work.ts';

const FLOOD = Number(process.env.MESSAGE_FLOOD ?? 240);
const MODEL_MS = 100;
const SENDERS = 8;

/** An OpenAI-compatible endpoint: after 100 ms it says of every text that no rule covers it. */
async function startModel() {
  const m = {
    url: '',
    calls: 0,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    m.calls += 1;
    await sleep(MODEL_MS);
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

it(`checks one message of another workspace in its usual time behind ${FLOOD} of one workspace`, async () => {
  await fx.admin.execute(sql`update workspaces set agent_messages = true`);
  const rule = (workspaceId: string, admits: string) =>
    addRule(
      { db: fx.admin, keys: fx.keys },
      { workspaceId, sentence: 'What people earn', principalIds: [admits] },
    );
  await rule(fx.kenso, fx.b);
  // The other workspace: two people, a rule and a loop of its own.
  const person = async (email: string, role: 'admin' | 'editor') => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email, current_workspace_id)
      values ('user', ${email}, ${email}, ${fx.other}) returning id`);
    const { id } = row as { id: string };
    await fx.admin.execute(sql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${fx.other}, ${id}, ${role})`);
    return testCaller({
      principalId: id,
      actsAs: id,
      displayName: email,
      email,
      workspaceId: fx.other,
      workspaceSlug: 'other',
      role,
    });
  };
  const [asC, asD] = [await person('c@test', 'admin'), await person('d@test', 'editor')];
  await putLoopSettings(fx.ctx, asC, {
    enabled: true,
    mode: 'direct',
    endpoint: 'fake',
    monthlyCapCents: 500,
  });
  await rule(fx.other, asC.principalId);

  let sessions = 0;
  const agent = async (by: typeof fx.asA) =>
    (
      await putSession(fx.ctx, by, {
        harness: 'claude-code',
        session: `session-${++sessions}`,
        state: 'working',
      })
    ).address;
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
  // The API's own queue: onebrain_app sends, as POST agent-messages does.
  const api = { ...fx.ctx, queue: await start(createQueue(fx.database.appUrl)) };

  const [from, to] = [await agent(fx.asA), await agent(fx.asB)];
  const [otherFrom, otherTo] = [await agent(asC), await agent(asD)];
  const stateOf = async (id: string) => {
    const [row] = await fx.admin.execute<{ state: string }>(
      sql`select state from agent_messages where id = ${id}`,
    );
    return row?.state;
  };
  /** One note in the other workspace, and how long it waited for its check. */
  const timed = async () => {
    const began = performance.now();
    const [sent] = await sendMessage(api, asC, {
      from: otherFrom,
      to: otherTo,
      text: 'The tests pass',
    });
    const { id } = sent as { id: string };
    while ((await stateOf(id)) === 'checking' && performance.now() - began < 60_000) {
      await sleep(25);
    }
    return { state: await stateOf(id), ms: Math.round(performance.now() - began) };
  };
  const alone = await timed();

  const began = performance.now();
  let next = 0;
  const sender = async () => {
    while (next < FLOOD) {
      const text = `Note ${next++} of the flood`;
      await sendMessage(api, fx.asA, { from, to, text });
    }
  };
  await Promise.all(Array.from({ length: SENDERS }, sender));
  const sentIn = Math.round(performance.now() - began);
  const behind = await timed();

  const states = () =>
    fx.admin.execute<{ state: string; n: number }>(sql`
      select state, count(*)::int as n from agent_messages
       where workspace_id = ${fx.kenso} and kind <> 'notice' group by state order by state`);
  const waiting = async () => (await states()).find(({ state }) => state === 'checking')?.n ?? 0;
  await expect.poll(waiting, { timeout: 120_000, interval: 100 }).toBe(0);
  const settledIn = Math.round(performance.now() - began);
  const settled = Object.fromEntries((await states()).map(({ state, n }) => [state, n]));
  // Not console.warn: vitest shows that of a failed test only.
  process.stderr.write(
    `One note in another workspace: ${alone.ms} ms alone, ${behind.ms} ms behind ${FLOOD} notes of ` +
      `one workspace (sent in ${sentIn} ms, settled ${settledIn} ms after the first as ` +
      `${JSON.stringify(settled)}, ${model.calls} calls, model ${MODEL_MS} ms)\n`,
  );
  expect(alone.state).toBe('ready');
  expect(behind.state).toBe('ready');
  // The aim is what it takes alone and one more turn of a reader. A busy machine fails over 3 s.
  expect(behind.ms).toBeLessThan(3_000);
  // Every note of the flood was decided, and none was lost.
  expect(Object.values(settled).reduce((sum, n) => sum + n, 0)).toBe(FLOOD);
}, 200_000);
