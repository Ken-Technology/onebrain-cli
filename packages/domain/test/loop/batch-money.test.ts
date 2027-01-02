// Loop task 41: batch mode stays inside the cap and leaves nothing at the provider. The real cap and
// the real meter (batches.test.ts mocks both), the fixture's in-process fake provider, and kinds
// that stand in for extract with a window of a fixed size. The last test revokes the key of kenso.
import { log } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { BATCH_KINDS } from '../../src/loop/batch-kinds.ts';
import { CLEANUP_TRIES, runBatches } from '../../src/loop/batches.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { getLoopStatus } from '../../src/loop/status.ts';
import { schemaInstruction } from '../../src/models/parse.ts';
import type { BatchItem, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// A request of 400 characters in all (the window, and the schema as the request states it), so 100
// tokens in, and 7,950 tokens out: at the fixture's prices (1 and 2 USD per million tokens, no
// batch factor) an item is estimated at 16,000 micro-dollars (loop task 48: the estimate counts the
// whole request, not the source's length).
const CHARS = 48_000;
const WINDOW = 'w'.repeat(400 - schemaInstruction({}).length);
const ITEM = 100 * 1 + 7_950 * 2;
// What the fake answers for an item: the window's tokens in and 3 out, far under its estimate.
const PAID = Math.ceil(WINDOW.length / 4) * 1 + 3 * 2;
const CAP_CENTS = 100; // 1,000,000 micro-dollars: room for 62 items
const CAP = CAP_CENTS * 10_000;

let fx: LoopFixture;
let deps: LoopDeps;
let sourceId: string;
const keys: string[] = []; // the key of every provider the job asked for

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
        maxTokens: 7_950,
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

const run = () => runBatches(deps, kinds);
/** `count` queued extractions of the fixture's one source, from ordinal `from` on. */
const queue = (count: number, from = 0) =>
  fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal)
    select ${fx.kenso}::uuid, ${sourceId}::uuid, n::int from generate_series(${from}::int, ${from + count - 1}::int) n`);
/** What the month spent and what the batches in flight are estimated at, in micro-dollars. */
const money = async () => {
  const row = await fx.one<{ spent: string; in_flight: string }>(sql`select
    (select coalesce(sum(cost_microusd), 0) from model_usage where workspace_id = ${fx.kenso}) as spent,
    (select coalesce(sum(estimate_microusd), 0) from loop_batches
      where workspace_id = ${fx.kenso} and state = 'submitted') as in_flight`);
  return { spent: Number(row.spent), inFlight: Number(row.in_flight) };
};
const batches = async () =>
  (
    await fx.admin.execute<{
      id: string;
      state: string;
      provider_batch_id: string;
      items: unknown[];
      estimate_microusd: string;
      cleanup: { key: string; left: number } | null;
    }>(
      sql`select id, state, provider_batch_id, items, estimate_microusd, cleanup from loop_batches
        where workspace_id = ${fx.kenso} order by submitted_at, created_at`,
    )
  ).map((row) => ({ ...row, items: row.items.length, estimate: Number(row.estimate_microusd) }));
const extractions = () =>
  fx.admin.execute<{ state: string; attempts: number }>(
    sql`select state, attempts from extractions where workspace_id = ${fx.kenso} order by ordinal`,
  );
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
      keys.push(key);
      return fx.deps.provider(endpoint, key);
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
  await fx.admin.execute(sql`update loop_settings set enabled = true, mode = 'batch', endpoint = 'fake',
    key_enc = null, paused_reason = null, monthly_cap_cents = ${CAP_CENTS} where workspace_id = ${fx.kenso}`);
  fx.provider.failDeletes(0);
  keys.length = 0;
});

describe('the cap in batch mode', () => {
  it('the estimates of the batches in flight never pass the room under the cap, run after run', async () => {
    await queue(300); // 4,800,000 micro-dollars of estimates against a cap of 1,000,000
    for (let runs = 0; runs < 4; runs++) {
      await run();
      const { spent, inFlight } = await money();
      expect(spent + inFlight).toBeLessThanOrEqual(CAP);
    }
    // The first run sent what fits, in one batch; the three after it found no room and waited.
    expect((await batches()).map((batch) => [batch.state, batch.items, batch.estimate])).toEqual([
      ['submitted', 62, 62 * ITEM],
    ]);
    const rows = await extractions();
    expect(rows.filter((row) => row.state === 'queued')).toHaveLength(300 - 62);
    expect(rows.every((row) => row.attempts === 0)).toBe(true); // waiting spends no retry
    expect(await pausedReason()).toBe('cap');
    const status = await getLoopStatus(fx.ctx, fx.asAdmin);
    expect(status.paused).toBe('cap');
    expect(status.usage).toMatchObject({ costCents: 0, inFlightCents: 100 }); // 99.2 cents, rounded up
  });

  it('a closed batch counts what it really cost instead of its estimate, and its room goes to the next', async () => {
    await queue(100);
    expect((await run()).submitted).toBe(62);
    fx.provider.finishBatches();
    expect(await run()).toEqual({ submitted: 38, applied: 62 }); // closed, then the rest fits
    const [first, second] = await batches();
    expect(first?.state).toBe('finished');
    expect(second).toMatchObject({ state: 'submitted', items: 38, estimate: 38 * ITEM });
    const { spent, inFlight } = await money();
    // Its usage, as the fake answered it: far under its estimate.
    expect(spent).toBe(62 * PAID);
    expect(inFlight).toBe(38 * ITEM);
    expect(spent + inFlight).toBeLessThanOrEqual(CAP);
    const status = await getLoopStatus(fx.ctx, fx.asAdmin);
    expect(status.usage).toMatchObject({ costCents: 1, inFlightCents: 61 });
    expect(status.paused).toBeNull();
  });

  it('an item that does not fit the room left waits at the cap, and the run after a raise sends it', async () => {
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 1 where workspace_id = ${fx.kenso}`,
    );
    await queue(1);
    expect(await run()).toEqual({ submitted: 0, applied: 0 }); // 16,000 does not fit in 10,000
    expect(await batches()).toEqual([]);
    expect(await pausedReason()).toBe('cap');
    await putLoopSettings(fx.ctx, fx.asAdmin, { monthlyCapCents: 2 });
    expect(await run()).toEqual({ submitted: 1, applied: 0 });
    expect(await pausedReason()).toBeNull();
  });
});

describe('what the provider holds', () => {
  it('deletes a closed batch at the provider, once, with the key that sent it', async () => {
    await queue(1);
    await run();
    const [sent] = await batches();
    const id = sent?.provider_batch_id ?? '';
    expect(sent?.cleanup).toEqual({ key: 'server', left: CLEANUP_TRIES });
    expect(fx.provider.held()).toContain(id);
    fx.provider.finishBatches();
    keys.length = 0;
    await run();
    expect((await batches())[0]).toMatchObject({ state: 'finished', cleanup: null });
    expect(fx.provider.held()).not.toContain(id);
    expect(fx.provider.deleted.filter((found) => found === id)).toHaveLength(1);
    expect(new Set(keys)).toEqual(new Set([process.env.FAKE_MODEL_KEY]));
    await run();
    expect(fx.provider.deleted.filter((found) => found === id)).toHaveLength(1);
  });

  it('a failed delete does not fail the job and is tried again, three times at most', async () => {
    await queue(1);
    await run();
    fx.provider.finishBatches();
    fx.provider.failDeletes(1);
    expect(await run()).toEqual({ submitted: 0, applied: 1 }); // the run goes on
    const [first] = await batches();
    expect(first?.cleanup).toEqual({ key: 'server', left: CLEANUP_TRIES - 1 });
    expect(fx.provider.held()).toContain(first?.provider_batch_id);
    // While the workspace waits for its endpoint, a run neither deletes nor spends a try.
    const pause = (reason: string | null) =>
      fx.admin.execute(
        sql`update loop_settings set paused_reason = ${reason} where workspace_id = ${fx.kenso}`,
      );
    await pause('endpoint');
    await run();
    expect((await batches())[0]?.cleanup).toEqual({ key: 'server', left: CLEANUP_TRIES - 1 });
    expect(fx.provider.held()).toContain(first?.provider_batch_id);
    await pause(null);
    await run();
    expect((await batches())[0]?.cleanup).toBeNull();
    expect(fx.provider.held()).not.toContain(first?.provider_batch_id);

    // Three failed tries give it up: a fourth run does not ask again.
    await queue(1, 1);
    await run();
    fx.provider.finishBatches();
    fx.provider.failDeletes(CLEANUP_TRIES);
    for (let runs = 0; runs < CLEANUP_TRIES; runs++) await run();
    const second = (await batches())[1];
    expect(second?.cleanup).toBeNull();
    await run();
    expect(fx.provider.held()).toContain(second?.provider_batch_id);
  });

  it('an endpoint or key change with a batch in flight answers 409 and names the way out; loop off cancels it, then the change goes through', async () => {
    await queue(2);
    await run();
    const [sent] = await batches();
    const own = ['own', 'batch', 'key'].join('-'); // built at run time
    for (const input of [{ endpoint: 'fake-two' }, { endpoint: null }, { key: own }]) {
      await expect(putLoopSettings(fx.ctx, fx.asAdmin, input)).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/^1 batch is still running .*onebrain admin loop off/),
      });
    }
    // Neither the cap nor the mode moves what a batch is polled with.
    await putLoopSettings(fx.ctx, fx.asAdmin, { monthlyCapCents: 200, mode: 'direct' });
    await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' });

    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(fx.provider.cancelled).toContain(sent?.provider_batch_id);
    expect((await batches())[0]?.state).toBe('submitted'); // the provider closes it on its own time
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect((await batches()).map((batch) => [batch.state, batch.cleanup])).toEqual([
      ['failed', null],
    ]);
    expect(fx.provider.held()).not.toContain(sent?.provider_batch_id);
    expect((await extractions()).map((row) => [row.state, row.attempts])).toEqual([
      ['queued', 0],
      ['queued', 0],
    ]);
    const changed = await putLoopSettings(fx.ctx, fx.asAdmin, { endpoint: 'fake-two' });
    expect(changed.endpoint).toBe('fake-two');
  });

  it('a revoked workspace has its batches cancelled and deleted with the server key; one sent with its own key is logged as not cancelled', async () => {
    await queue(1);
    await run();
    const [sent] = await batches();
    // A second batch at the provider, sent with the workspace's own key.
    const ownBatch = await fx.provider.submitBatch([
      { customId: 'own', request: { messages: [], schemaName: 'x', jsonSchema: {} } },
    ]);
    const [row] =
      await fx.sql`insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items, cleanup)
      values (${fx.kenso}, ${ownBatch}, 'fake', 'extract', '[]'::jsonb, ${JSON.stringify({ key: 'workspace', left: 3 })}::jsonb)
      returning id`;
    // What revoke_workspace_key and the key-revoke job do (sql/41-lifecycle.sql, 76-loop-lifecycle.sql).
    await fx.sql`update workspace_keys set state = 'revoked', wrapped_key = decode('', 'hex')
      where workspace_id = ${fx.kenso}`;
    await fx.sql.begin(async (tx) => {
      await tx`select set_config('app.workspace_id', ${fx.kenso}, true)`;
      await tx`select * from delete_loop_data(${fx.kenso}::uuid)`;
    });
    const warn = vi.spyOn(log, 'warn');
    keys.length = 0;

    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(fx.provider.cancelled).toContain(sent?.provider_batch_id);
    expect(fx.provider.held()).not.toContain(sent?.provider_batch_id);
    expect(keys).toEqual([process.env.FAKE_MODEL_KEY]); // the server's, for its own batch only
    expect(fx.provider.cancelled).not.toContain(ownBatch);
    expect(fx.provider.held()).toContain(ownBatch);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be cancelled'), {
      batchId: row?.id,
    });
    expect((await batches()).map((batch) => [batch.state, batch.cleanup])).toEqual([
      ['failed', null],
      ['failed', null],
    ]);
    warn.mockRestore();
    await run(); // nothing is left to try
    expect(keys).toHaveLength(1);
  });
});
