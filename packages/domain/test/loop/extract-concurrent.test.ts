// Extractions that run at once (LOOP_CONCURRENCY above 1), on the real job: what the cap, the
// usage rows, the endpoint pause and the chain's failure count do when several calls are out
// together. The model holds its answers until the test lets them go.
import { setTimeout as sleep } from 'node:timers/promises';
import type { ModelProvider, ModelRequest } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { runExtraction } from '../../src/loop/extract.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { reportOutcome } from '../../src/models/chain.ts';
import { EndpointTrouble } from '../../src/models/errors.ts';
import { MICRO_USD_PER_CENT } from '../../src/models/usage.ts';
import type { LoopDeps } from '../../src/types.ts';
import { FAKE_PRICES, type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ env: { LOOP_CONCURRENCY: '4' } });
});
afterAll(() => fx?.close());
beforeEach(async () => {
  reportOutcome('fake', fx.kenso, true); // no failures in a row left by an earlier test
  await fx.admin.execute(sql`delete from model_usage where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`
    update loop_settings set paused_reason = null, monthly_cap_cents = 500
    where workspace_id = ${fx.kenso}`);
});

/** What every answered call costs here: 4,000 input tokens at the fixture's price. */
const USAGE = { inputTokens: 4_000, cachedTokens: 0, outputTokens: 0 };
const CALL_COST = USAGE.inputTokens * FAKE_PRICES.input; // micro-dollars

/** A model whose calls stay out until the test lets them go; `fail` makes them fail instead of answer. */
function model() {
  const complete: ModelProvider['complete'] = async (request, schema) => {
    m.calls.push(request);
    m.inFlight += 1;
    m.most = Math.max(m.most, m.inFlight);
    try {
      await new Promise<void>((go) => m.waiting.push(go));
      if (m.fail) throw m.fail;
      return { value: schema.parse({ items: [] }), usage: USAGE, model: 'fake-model' };
    } finally {
      m.inFlight -= 1;
    }
  };
  const m = {
    calls: [] as ModelRequest[],
    inFlight: 0,
    most: 0,
    fail: null as EndpointTrouble | null,
    waiting: [] as (() => void)[],
    /** Lets the calls that are out come back. */
    open() {
      for (const go of m.waiting.splice(0)) go();
    },
    provider: { ...fx.provider, complete } as ModelProvider,
  };
  return m;
}
const depsWith = (m: ReturnType<typeof model>): LoopDeps => ({
  ...fx.deps,
  provider: () => m.provider,
});

/** `count` sessions, each with its queued extraction. Answers the jobs. */
async function queued(count: number) {
  for (let i = 0; i < count; i++) await fx.addSource(`user: hello ${i}\nassistant: nothing new.`);
  await queueExtractions(fx.deps, await fx.state());
  const rows = await fx.admin.execute<{ id: string }>(
    sql`select id from extractions where workspace_id = ${fx.kenso} and state = 'queued' order by created_at, id`,
  );
  return rows.map((row) => ({ workspaceId: fx.kenso, extractionId: row.id }));
}
const rows = () =>
  fx.admin.execute<{ state: string; attempts: number }>(
    sql`select state, attempts from extractions where workspace_id = ${fx.kenso} order by created_at, id`,
  );
const spent = async () =>
  Number(
    (
      await fx.one<{ total: string }>(
        sql`select coalesce(sum(cost_microusd), 0) as total from model_usage where workspace_id = ${fx.kenso}`,
      )
    ).total,
  );
const paused = async () =>
  (
    await fx.one<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`,
    )
  ).paused_reason;
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done(); waited += 20) {
    if (waited > 15_000) throw new Error('It never happened');
    await sleep(20);
  }
}

it('passes the cap by no more than the calls that were out when it was reached, counts every one, and sends nothing after', async () => {
  const jobs = await queued(6);
  // A cap of 1 cent with 8,000 of its 10,000 micro-dollars spent: room for half a call.
  await fx.admin.execute(
    sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
  );
  await fx.admin.execute(sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             cached_tokens, output_tokens, cost_microusd, batch, at)
    values (${fx.kenso}, 'extract', 'fake', 'fake-model', 0, 0, 0, 0, 8000, false,
            ${fx.clock.now.toISOString()}::timestamptz)`);
  const m = model();
  const deps = depsWith(m);

  // Four at once, as four readers: each saw room before any of them came back.
  const first = jobs.slice(0, 4).map((job) => runExtraction(deps, job));
  await until(() => m.inFlight === 4);
  m.open();
  await Promise.all(first);
  // The two after them meet the cap before they read their source: no call.
  await Promise.all(jobs.slice(4).map((job) => runExtraction(deps, job)));

  expect(m.calls).toHaveLength(4);
  const cap = 1 * MICRO_USD_PER_CENT;
  expect(await spent()).toBe(8_000 + 4 * CALL_COST); // every call that went out has its row
  expect((await spent()) - cap).toBeLessThanOrEqual(4 * CALL_COST); // over by at most the four
  expect(await paused()).toBe('cap');
  expect(await rows()).toEqual([
    ...Array.from({ length: 4 }, () => ({ state: 'done', attempts: 0 })),
    { state: 'queued', attempts: 0 }, // they wait for the next month, with no attempt spent
    { state: 'queued', attempts: 0 },
  ]);
});

it('counts four calls that fail together as one failure: the endpoint is paused, no row spends an attempt, and the next call still goes out', async () => {
  const jobs = await queued(5);
  const m = model();
  const deps = depsWith(m);
  m.fail = new EndpointTrouble('server', 503);

  const burst = jobs.slice(0, 4).map((job) => runExtraction(deps, job));
  await until(() => m.inFlight === 4);
  m.open();
  await Promise.all(burst);

  expect(await paused()).toBe('endpoint');
  expect(await rows()).toEqual(Array.from({ length: 5 }, () => ({ state: 'queued', attempts: 0 })));
  expect(await spent()).toBe(0); // a 503 is not paid for

  // fallbackFailures is 3. Four failures counted one by one would rest the endpoint now, and this
  // job would wait without calling. They were one failure, so it calls, and its answer lifts the pause.
  m.fail = null;
  const next = runExtraction(deps, jobs[4] as (typeof jobs)[number]);
  await until(() => m.inFlight === 1);
  m.open();
  await next;
  expect(m.calls).toHaveLength(5);
  expect(await paused()).toBeNull();
  expect((await rows()).map((row) => row.state)).toEqual([
    'queued',
    'queued',
    'queued',
    'queued',
    'done',
  ]);
});

it('rests the endpoint once the trouble outlasts three lots of calls, and then sends nothing', async () => {
  const jobs = await queued(4);
  const m = model();
  const deps = depsWith(m);
  m.fail = new EndpointTrouble('rate_limited', 429);

  for (let lot = 0; lot < 3; lot++) {
    const out = jobs.map((job) => runExtraction(deps, job));
    await until(() => m.inFlight === 4);
    await sleep(2); // the next lot goes out in a later millisecond than this one failed in
    m.open();
    await Promise.all(out);
    await sleep(2);
  }
  expect(m.calls).toHaveLength(12);

  // Three failures in a row: the workspace's endpoint rests, and its jobs wait without calling.
  await Promise.all(jobs.map((job) => runExtraction(deps, job)));
  expect(m.calls).toHaveLength(12);
  expect(await paused()).toBe('endpoint');
  expect(await rows()).toEqual(Array.from({ length: 4 }, () => ({ state: 'queued', attempts: 0 })));
});

it('sends a window once when a second job for its row comes while the first is out with its call', async () => {
  const [job] = await queued(1);
  if (!job) throw new Error('no job');
  const m = model();
  const deps = depsWith(m);

  const first = runExtraction(deps, job);
  await until(() => m.inFlight === 1);
  await runExtraction(deps, job); // as the tick sends a row that is still queued again
  expect(m.calls).toHaveLength(1);
  m.open();
  await first;

  expect(m.calls).toHaveLength(1);
  expect(await spent()).toBe(CALL_COST);
  expect(await rows()).toEqual([{ state: 'done', attempts: 0 }]);
});
