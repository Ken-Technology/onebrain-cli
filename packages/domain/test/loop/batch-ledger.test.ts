// Loop task 48: every batch is written down before it is sent, so none is paid for and uncounted.
// The real cap and the real meter, the fixture's in-process fake provider behind a wrapper that can
// fail, break or hold a submit, and kinds that stand in for extract with a window of a fixed size
// (as batch-money.test.ts).
import type { BatchJob, ModelUsage } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { BATCH_KINDS } from '../../src/loop/batch-kinds.ts';
import {
  BATCH_MAX_AGE_MS,
  CLEANUP_TRIES,
  itemEstimate,
  runBatches,
  unsentMaxAgeMs,
  usesBatch,
} from '../../src/loop/batches.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { getLoopStatus } from '../../src/loop/status.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { pickEndpoint, reportOutcome } from '../../src/models/chain.ts';
import { EndpointTrouble } from '../../src/models/errors.ts';
import { schemaInstruction } from '../../src/models/parse.ts';
import type { BatchItem, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// A request of 48,000 characters in all (the window and the schema as the request states it), and
// 2,000 tokens out: at the fixture's prices (1 and 2 USD per million tokens, no batch factor) an
// item is estimated at 16,000 micro-dollars.
const CHARS = 48_000;
const WINDOW = 'w'.repeat(CHARS - schemaInstruction({}).length);
const ITEM = 12_000 * 1 + 2_000 * 2;
const CAP_CENTS = 100; // 1,000,000 micro-dollars: room for 62 items
const CAP = CAP_CENTS * 10_000;
// What a provider's submit throws when the create call timed out: it carries usage, the sign that
// the request left and may be billed (batch-openai.ts).
const MAY_BE_BILLED: ModelUsage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };

let fx: LoopFixture;
let deps: LoopDeps;
let sourceId: string;
// What the next submits do instead of reaching the fake provider: throw, or wait for a promise.
let submits: ((jobs: BatchJob[]) => Promise<void>)[] = [];

const kinds = {
  extract: {
    due: async () =>
      (
        await fx.admin.execute<{ id: string }>(
          sql`select id from extractions where workspace_id = ${fx.kenso} and state = 'queued' order by ordinal`,
        )
      ).map((row) => ({ customId: row.id, kind: 'extract' as const, extractionId: row.id })),
    prepare: async () => ({
      request: {
        messages: [{ role: 'user' as const, content: WINDOW }],
        maxTokens: 2_000,
        schemaName: 'extract',
        jsonSchema: {},
      },
      schema: z.unknown(),
      charsRead: CHARS,
      jobKind: 'extract' as const,
    }),
    apply: async (_deps: LoopDeps, item: BatchItem) => {
      await fx.admin.execute(
        sql`update extractions set state = 'done' where id = ${item.customId} and state = 'submitted'`,
      );
    },
    fail: async () => {},
  },
  draft: {
    due: async () => [],
    prepare: async () => null,
    apply: async () => {},
    fail: async () => {},
  },
} as unknown as typeof BATCH_KINDS;

const run = (with_: LoopDeps = deps) => runBatches(with_, kinds);
/** `count` queued extractions of the fixture's one source, from ordinal `from` on. */
const queue = (count: number, from = 0) =>
  fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal)
    select ${fx.kenso}::uuid, ${sourceId}::uuid, n::int from generate_series(${from}::int, ${from + count - 1}::int) n`);
/** What was counted as spent and what the batches in flight are estimated at, in micro-dollars. */
const money = async () => {
  const row = await fx.one<{ spent: string; rows: string; in_flight: string }>(sql`select
    (select coalesce(sum(cost_microusd), 0) from model_usage where workspace_id = ${fx.kenso}) as spent,
    (select count(*) from model_usage where workspace_id = ${fx.kenso}) as rows,
    (select coalesce(sum(estimate_microusd), 0) from loop_batches
      where workspace_id = ${fx.kenso} and state = 'submitted') as in_flight`);
  return { spent: Number(row.spent), rows: Number(row.rows), inFlight: Number(row.in_flight) };
};
const batches = async () =>
  (
    await fx.admin.execute<{
      id: string;
      state: string;
      provider_batch_id: string | null;
      items: { customId: string }[];
      estimate_microusd: string;
      cleanup: { key: string; left: number } | null;
    }>(
      sql`select id, state, provider_batch_id, items, estimate_microusd, cleanup from loop_batches
        where workspace_id = ${fx.kenso} order by submitted_at, created_at`,
    )
  ).map((row) => ({
    ...row,
    ids: row.items.map((item) => item.customId),
    items: row.items.length,
    estimate: Number(row.estimate_microusd),
  }));
const extractions = () =>
  fx.admin.execute<{ state: string; attempts: number; batch_id: string | null }>(
    sql`select state, attempts, batch_id from extractions where workspace_id = ${fx.kenso} order by ordinal`,
  );
const settings = (set: ReturnType<typeof sql>) =>
  fx.admin.execute(sql`update loop_settings set ${set} where workspace_id = ${fx.kenso}`);
const pausedReason = async () =>
  (
    await fx.one<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`,
    )
  ).paused_reason;

beforeAll(async () => {
  fx = await loopFixture({ mode: 'batch' });
  deps = {
    ...fx.deps,
    provider: (endpoint, key) => {
      const real = fx.deps.provider(endpoint, key);
      return {
        ...real,
        submitBatch: async (jobs) => {
          await submits.shift()?.(jobs);
          return real.submitBatch(jobs);
        },
      };
    },
  };
  sourceId = await fx.addSource('user: Any news on Acme?\nassistant: The renewal moved to April.');
});
afterAll(() => fx?.close());
beforeEach(async () => {
  for (const table of ['extractions', 'loop_batches', 'model_usage']) {
    await fx.admin.execute(
      sql`delete from ${sql.identifier(table)} where workspace_id = ${fx.kenso}`,
    );
  }
  await settings(sql`enabled = true, mode = 'batch', endpoint = 'fake', key_enc = null,
    paused_reason = null, monthly_cap_cents = ${CAP_CENTS}`);
  fx.clock.now = new Date();
  submits = [];
});

describe('a batch is written down before it is sent', () => {
  it('a submit that times out leaves a closed row, its estimate counted as spent, and the items queued again', async () => {
    await queue(3);
    submits = [
      async () => {
        throw new EndpointTrouble('timeout', null, MAY_BE_BILLED);
      },
    ];
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(
      (await batches()).map((b) => [b.state, b.provider_batch_id, b.items, b.cleanup]),
    ).toEqual([['failed', null, 3, null]]);
    // The provider may have taken it: what it may cost is counted, once, and the cap sees it.
    expect(await money()).toEqual({ spent: 3 * ITEM, rows: 1, inFlight: 0 });
    const status = await getLoopStatus(fx.ctx, fx.asAdmin);
    expect(status.usage).toMatchObject({ costCents: 5, inFlightCents: 0 }); // 4.8 cents, rounded up
    expect((await extractions()).map((row) => [row.state, row.attempts, row.batch_id])).toEqual(
      Array(3).fill(['queued', 0, null]), // waiting spends no retry
    );
    expect(await pausedReason()).toBe('endpoint');
    // The pause over, the same items go out again, inside what the counted estimate left.
    await settings(sql`paused_reason = null`);
    expect(await run()).toEqual({ submitted: 3, applied: 0 });
    const after = await money();
    expect(after).toMatchObject({ spent: 3 * ITEM, inFlight: 3 * ITEM });
    expect(after.spent + after.inFlight).toBeLessThanOrEqual(CAP);
  });

  it('a submit the endpoint refused outright closes the row with nothing counted', async () => {
    await queue(2);
    submits = [
      async () => {
        throw new EndpointTrouble('server', 503);
      },
    ];
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect((await batches()).map((b) => [b.state, b.provider_batch_id])).toEqual([
      ['failed', null],
    ]);
    expect(await money()).toEqual({ spent: 0, rows: 0, inFlight: 0 });
    expect((await extractions()).map((row) => [row.state, row.attempts])).toEqual(
      Array(2).fill(['queued', 0]),
    );
    expect(await pausedReason()).toBe('endpoint');
  });

  it('a row with no id is in flight while it is young, and the next run after the limit closes it as a timed-out submit', async () => {
    await queue(2);
    submits = [
      async () => {
        throw new Error('the worker stopped here'); // between the row and the provider's id
      },
    ];
    await run();
    const [left] = await batches();
    expect(left).toMatchObject({ state: 'submitted', provider_batch_id: null, items: 2 });
    expect(await money()).toEqual({ spent: 0, rows: 0, inFlight: 2 * ITEM });
    // Still in flight for the cap, for the items and for a settings change; never polled.
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect((await extractions()).map((row) => [row.state, row.batch_id])).toEqual(
      Array(2).fill(['submitted', left?.id]),
    );
    await expect(
      putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake-two' }),
    ).rejects.toMatchObject({ code: 'conflict' });

    fx.clock.now = new Date(fx.clock.now.getTime() + unsentMaxAgeMs(deps.env) + 1_000);
    expect(await run()).toEqual({ submitted: 2, applied: 0 }); // closed, and its items sent again
    const [closed, sent] = await batches();
    expect(closed).toMatchObject({ state: 'failed', provider_batch_id: null, cleanup: null });
    expect(sent).toMatchObject({ state: 'submitted', items: 2 });
    expect(sent?.provider_batch_id).toMatch(/^fake-batch-/);
    expect(await money()).toEqual({ spent: 2 * ITEM, rows: 1, inFlight: 2 * ITEM });
  });

  it('a second run that starts while the first is between its row and its provider call takes only the room and the items that are left', async () => {
    await queue(40);
    let entered = () => {};
    const inSubmit = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    submits = [
      async () => {
        entered();
        await held;
      },
    ];
    const first = run();
    await inSubmit; // the first run's row is committed, and its provider call has not answered
    await queue(40, 40);
    const second = await run();
    // Room for 62 in all: the first holds 40, so the second sends 22, none of them the first's.
    expect(second).toEqual({ submitted: 22, applied: 0 });
    const during = await money();
    expect(during.inFlight).toBe(62 * ITEM);
    expect(during.inFlight).toBeLessThanOrEqual(CAP);
    release();
    expect(await first).toEqual({ submitted: 40, applied: 0 });
    const all = await batches();
    expect(all.map((b) => [b.state, b.items])).toEqual([
      ['submitted', 40],
      ['submitted', 22],
    ]);
    const ids = all.flatMap((b) => b.ids);
    expect(new Set(ids).size).toBe(ids.length); // no item is in two batches
    expect(all.every((b) => b.provider_batch_id !== null)).toBe(true);
    expect((await money()).inFlight).toBe(62 * ITEM);
    expect((await extractions()).filter((row) => row.state === 'submitted')).toHaveLength(62);
  });

  it('a normal submit, poll and close counts the real usage in place of the estimate, once', async () => {
    await queue(3);
    expect(await run()).toEqual({ submitted: 3, applied: 0 });
    const [sent] = await batches();
    expect(sent).toMatchObject({
      state: 'submitted',
      items: 3,
      estimate: 3 * ITEM,
      cleanup: { key: 'server', left: CLEANUP_TRIES },
    });
    expect(sent?.provider_batch_id).toMatch(/^fake-batch-/);
    expect(await money()).toEqual({ spent: 0, rows: 0, inFlight: 3 * ITEM });
    fx.provider.finishBatches();
    expect(await run()).toEqual({ submitted: 0, applied: 3 });
    // As the fake answered: the window's tokens in and 3 out an item, under its estimate.
    const real = 3 * (Math.ceil(WINDOW.length / 4) * 1 + 3 * 2);
    expect(await money()).toEqual({ spent: real, rows: 3, inFlight: 0 });
    await run();
    expect(await money()).toEqual({ spent: real, rows: 3, inFlight: 0 });
    expect((await batches()).map((b) => b.state)).toEqual(['finished']);
  });
});

describe('a batch that is given up', () => {
  it('an endpoint taken off the list closes its batch, counts the estimate, and frees the endpoint change', async () => {
    await queue(1);
    await run();
    const gone = {
      ...deps,
      env: {
        ...deps.env,
        MODEL_ENDPOINTS: deps.env.MODEL_ENDPOINTS.filter((entry) => entry.name !== 'fake'),
      },
    };
    expect(await run(gone)).toEqual({ submitted: 0, applied: 0 });
    expect((await batches()).map((b) => [b.state, b.cleanup])).toEqual([['failed', null]]);
    expect(await money()).toEqual({ spent: ITEM, rows: 1, inFlight: 0 });
    expect((await extractions()).map((row) => [row.state, row.attempts])).toEqual([['queued', 0]]);
    const changed = await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake-two' });
    expect(changed.endpoint).toBe('fake-two');
  });

  it('after 48 hours it counts the estimate, and with the loop off the pause for an endpoint is lifted so what it left is cleaned up', async () => {
    await queue(1);
    await run();
    await settings(sql`enabled = false, paused_reason = 'endpoint'`);
    fx.clock.now = new Date(fx.clock.now.getTime() + BATCH_MAX_AGE_MS + 60_000);
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    const [closed] = await batches();
    expect(closed?.state).toBe('failed');
    expect(await money()).toEqual({ spent: ITEM, rows: 1, inFlight: 0 });
    expect(await pausedReason()).toBeNull();
    // The same run went on to the delete: the fake still runs the batch, so one try is spent.
    expect(closed?.cleanup).toEqual({ key: 'server', left: CLEANUP_TRIES - 1 });
    expect((await extractions()).map((row) => [row.state, row.attempts])).toEqual([['queued', 0]]);
  });
});

describe('the estimate and who batches', () => {
  it('the estimate counts the system prompt, the schema and the input, and the output limit', async () => {
    const [endpoint] = deps.env.MODEL_ENDPOINTS;
    if (!endpoint) throw new Error('the fixture has an endpoint');
    const jsonSchema = { type: 'object', properties: { items: { type: 'array' } } };
    const request = {
      system: 's'.repeat(4_000),
      messages: [{ role: 'user' as const, content: 'i'.repeat(8_000) }],
      maxTokens: 500,
      schemaName: 'extract',
      jsonSchema,
    };
    const prepared = {
      request,
      schema: z.unknown(),
      charsRead: 8_000,
      jobKind: 'extract' as const,
    };
    const text = 4_000 + 8_000 + schemaInstruction(jsonSchema).length;
    expect(itemEstimate(endpoint, prepared)).toBe(Math.ceil(text / 4) * 1 + 500 * 2);
    // More than the input alone, which is all the estimate used to count.
    expect(itemEstimate(endpoint, prepared)).toBeGreaterThan(2_000 * 1 + 500 * 2 + 1_000);
    const half = { ...endpoint, prices: { ...endpoint.prices, batchFactor: 0.5 } };
    expect(itemEstimate(half, prepared)).toBe(Math.ceil((Math.ceil(text / 4) + 1_000) / 2));
  });

  it('a batch workspace whose endpoint rests still batches: the tick sends no direct job and the batch job waits', async () => {
    const state = await fx.state();
    await queue(2);
    for (let failures = 0; failures < 3; failures++) {
      reportOutcome('fake', fx.kenso, false, fx.clock.now);
    }
    try {
      expect(pickEndpoint(deps, state)).toBeNull(); // it rests
      expect(usesBatch(deps, state, 'extract')).toBe(true);
      fx.sent.length = 0;
      await queueExtractions(deps, state);
      expect(fx.sent.filter((job) => job.name === 'loop-extract')).toEqual([]);
      expect(await run()).toEqual({ submitted: 0, applied: 0 });
      expect(await batches()).toEqual([]);
      expect((await extractions()).map((row) => [row.state, row.attempts])).toEqual(
        Array(2).fill(['queued', 0]),
      );
    } finally {
      reportOutcome('fake', fx.kenso, true);
    }
    expect(await run()).toEqual({ submitted: 2, applied: 0 }); // the rest over, the work goes out
  });
});
