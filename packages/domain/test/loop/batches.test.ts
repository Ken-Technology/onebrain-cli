import {
  type BatchJob,
  type BatchStatus,
  BULK_PRIORITY,
  type ModelEndpoint,
  type ModelProvider,
} from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { BATCH_KINDS } from '../../src/loop/batch-kinds.ts';
import {
  BATCH_MAX_AGE_MS,
  MAX_BATCH_ITEMS,
  runBatches,
  unsentMaxAgeMs,
  usesBatch,
} from '../../src/loop/batches.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { assertUnderCap } from '../../src/models/cap.ts';
import { pickEndpoint, reportOutcome } from '../../src/models/chain.ts';
import { EndpointTrouble, LoopWait } from '../../src/models/errors.ts';
import { recordUsage } from '../../src/models/usage.ts';
import type { BatchItem, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// The room under the cap: room for everything here. batch-money.test.ts runs the real cap.
const ROOM = vi.hoisted(() => Number.MAX_SAFE_INTEGER);
vi.mock('../../src/models/cap.ts', async (original) => ({
  ...(await original<typeof import('../../src/models/cap.ts')>()),
  assertUnderCap: vi.fn(async () => ROOM),
  roomLeft: vi.fn(async () => ROOM), // what the batch job reads again under its lock
}));
vi.mock('../../src/models/usage.ts', async (original) => ({
  ...(await original<typeof import('../../src/models/usage.ts')>()),
  recordUsage: vi.fn(async () => {}),
}));
// The real crypto, with a note of every column that is decrypted: when a workspace's own key is read.
// The same spy as in extract.test.ts.
const decrypted = vi.hoisted(() => [] as string[]);
vi.mock('../../src/crypto/index.ts', async (original) => {
  const real = await original<typeof import('../../src/crypto/index.ts')>();
  const noted: typeof real.decryptField = (tx, ctx, workspaceId, column, rowId, bytes) => {
    decrypted.push(column);
    return real.decryptField(tx, ctx, workspaceId, column, rowId, bytes);
  };
  return { ...real, decryptField: noted };
});
const KEY_COLUMN = 'loop_settings.key_enc';

const MARKER = 'the-renewal-moved-to-april';
const QUOTE = 'we agreed the Acme renewal moves from March to April';
const USAGE = { inputTokens: 10, cachedTokens: 0, outputTokens: 4 };
const ok = (customId: string, text = '{"items":[]}') => ({
  customId,
  ok: true as const,
  text,
  usage: USAGE,
});

let fx: LoopFixture;
let sourceId: string;
let deps: LoopDeps;
let now = new Date();

// The provider the job talks to.
const model = {
  submitted: [] as BatchJob[][],
  polled: [] as string[],
  keys: [] as string[], // the key of every provider the job asked for
  tries: 0, // submit calls, also the ones that met trouble
  status: { state: 'running', results: [] } as BatchStatus,
  trouble: false,
  afterSubmit: () => {},
};
const provider: ModelProvider = {
  capabilities: { strictSchema: true, batch: true },
  complete: async () => {
    throw new Error('a batch test makes no direct call');
  },
  submitBatch: async (jobs) => {
    model.tries += 1;
    if (model.trouble) throw new EndpointTrouble('server', 503);
    model.submitted.push(jobs);
    model.afterSubmit();
    return `batch-${model.submitted.length}`;
  },
  batchResults: async (id) => {
    model.polled.push(id);
    if (model.trouble) throw new EndpointTrouble('server', 503);
    return model.status;
  },
};

// Kinds that record their calls and treat a row as the real extract kind does.
const calls = {
  prepared: [] as string[],
  applied: [] as string[],
  failed: [] as [string, string][],
};
let draftsDue: BatchItem[] = [];
const kinds = {
  extract: {
    due: async () =>
      (
        await fx.admin.execute<{ id: string }>(
          sql`select id from extractions where workspace_id = ${fx.kenso} and state = 'queued' order by ordinal`,
        )
      ).map((row) => ({ customId: row.id, kind: 'extract' as const, extractionId: row.id })),
    prepare: async (_deps: LoopDeps, item: BatchItem) => {
      calls.prepared.push(item.customId);
      return {
        request: {
          messages: [{ role: 'user' as const, content: MARKER }],
          schemaName: 'extract',
          jsonSchema: {},
        },
        schema: z.unknown(),
        charsRead: 120,
        jobKind: 'extract' as const,
      };
    },
    // As applyExtraction: a batch result is written only to a row that is still submitted.
    apply: async (_deps: LoopDeps, item: BatchItem) => {
      calls.applied.push(item.customId);
      await fx.admin.execute(
        sql`update extractions set state = 'done' where id = ${item.customId} and state = 'submitted'`,
      );
    },
    // As failExtraction: one more attempt, from queued or submitted; batch_id stays.
    fail: async (_deps: LoopDeps, item: BatchItem, errorKind: string) => {
      calls.failed.push([item.customId, errorKind]);
      await fx.admin.execute(sql`update extractions set attempts = attempts + 1, state = 'queued'
        where id = ${item.customId} and state in ('queued', 'submitted')`);
    },
  },
  draft: {
    due: async () => draftsDue,
    prepare: async (_deps: LoopDeps, item: BatchItem) => {
      calls.prepared.push(item.customId);
      return {
        request: {
          messages: [{ role: 'user' as const, content: MARKER }],
          schemaName: 'draft',
          jsonSchema: {},
        },
        schema: z.unknown(),
        charsRead: 40,
        jobKind: 'draft' as const,
      };
    },
    apply: async (_deps: LoopDeps, item: BatchItem) => {
      calls.applied.push(item.customId);
    },
    fail: async () => {},
  },
} as unknown as typeof BATCH_KINDS;

// The fixture's two entries with another batch kind.
const endpointsEnv = (batch: ModelEndpoint['batch']) => ({
  ...fx.deps.env,
  MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) => ({ ...entry, batch })),
});
const rows = () =>
  fx.admin.execute<{ id: string; state: string; batch_id: string | null; attempts: number }>(
    sql`select id, state, batch_id, attempts from extractions where workspace_id = ${fx.kenso} order by ordinal`,
  );
const batches = () =>
  fx.admin.execute<{
    id: string;
    state: string;
    kind: string;
    endpoint: string;
    provider_batch_id: string | null;
    items: Record<string, unknown>[];
    finished_at: string | null;
  }>(
    sql`select id, state, kind, endpoint, provider_batch_id, items, finished_at from loop_batches where workspace_id = ${fx.kenso} order by submitted_at, created_at`,
  );
// The audit log keeps the events of the tests before: read the ones of one batch.
const audits = async (action: string, batchId: string | undefined) =>
  (
    await fx.admin.execute<{
      detail: Record<string, unknown>;
      resource_kind: string;
      resource_id: string;
    }>(
      sql`select detail, resource_kind, resource_id from audit_events where workspace_id = ${fx.kenso} and action = ${action} order by seq`,
    )
  ).filter((event) => event.detail.batchId === batchId);
const pausedReason = async () =>
  (
    await fx.one<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`,
    )
  ).paused_reason;
/** Sets the pause for an endpoint as if it began that many minutes ago. */
const pause = (minutesAgo: number) =>
  fx.admin.execute(sql`update loop_settings set paused_reason = 'endpoint', updated_at = now() - ${minutesAgo} * interval '1 minute'
    where workspace_id = ${fx.kenso}`);
/** Lets that many minutes pass for the pause: the tick reads its age from updated_at. */
const later = (minutes: number) =>
  fx.admin.execute(
    sql`update loop_settings set updated_at = updated_at - ${minutes} * interval '1 minute' where workspace_id = ${fx.kenso}`,
  );
/** That many queued extractions of the fixture's one source. */
const queue = (count: number) =>
  fx.admin.execute(sql`insert into extractions (workspace_id, source_item_id, ordinal)
    select ${fx.kenso}::uuid, ${sourceId}::uuid, n::int from generate_series(0, ${count - 1}::int) n`);
const run = () => runBatches(deps, kinds);
const tick = async () => queueExtractions(deps, await fx.state());

beforeAll(async () => {
  fx = await loopFixture({ mode: 'batch' });
  deps = {
    ...fx.deps,
    now: () => now,
    provider: (_endpoint, key) => {
      model.keys.push(key);
      return provider;
    },
  };
  sourceId = await fx.addSource(`user: Any news on Acme?\nassistant: Yes, ${QUOTE}.`);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from extractions where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`delete from loop_batches where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`delete from model_usage where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`update loop_settings set mode = 'batch', endpoint = 'fake', key_enc = null, paused_reason = null
    where workspace_id = ${fx.kenso}`);
  Object.assign(model, {
    submitted: [],
    polled: [],
    keys: [],
    tries: 0,
    status: { state: 'running', results: [] },
    trouble: false,
    afterSubmit: () => {},
  });
  Object.assign(calls, { prepared: [], applied: [], failed: [] });
  draftsDue = [];
  fx.sent.length = 0;
  decrypted.length = 0;
  now = new Date();
  deps.env = endpointsEnv('openai');
  vi.mocked(assertUnderCap).mockReset().mockResolvedValue(ROOM);
  vi.mocked(recordUsage).mockClear();
});

describe('submitting', () => {
  it('sends the queued extractions as one batch, marks them, and stores ids and counts only', async () => {
    await queue(3);
    expect(await run()).toEqual({ submitted: 3, applied: 0 });
    expect(model.submitted).toHaveLength(1);
    const [batch] = await batches();
    expect(batch).toMatchObject({
      state: 'submitted',
      kind: 'extract',
      endpoint: 'fake',
      provider_batch_id: 'batch-1',
    });
    const extractions = await rows();
    expect(extractions.map((row) => [row.state, row.batch_id])).toEqual(
      Array(3).fill(['submitted', batch?.id]),
    );
    for (const item of batch?.items ?? []) {
      expect(Object.keys(item).sort()).toEqual(['charsRead', 'customId', 'extractionId', 'kind']);
    }
    const events = await audits('loop.batch.submit', batch?.id);
    expect(events).toEqual([
      {
        resource_kind: 'workspace',
        resource_id: fx.kenso,
        detail: { batchId: batch?.id, kind: 'extract', items: 3 },
      },
    ]);
    expect(JSON.stringify([await batches(), events])).not.toContain(MARKER);
    expect(assertUnderCap).toHaveBeenCalledTimes(1);
    expect(model.keys).toEqual([process.env.FAKE_MODEL_KEY]); // no key of its own: the server's
    // The batch is still running: the next run polls it and sends nothing new.
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(model.submitted).toHaveLength(1);
    expect(model.polled).toEqual(['batch-1']);
  });

  it('puts at most 500 items in a batch and leaves the rest for the next run', async () => {
    await queue(MAX_BATCH_ITEMS + 1);
    expect((await run()).submitted).toBe(MAX_BATCH_ITEMS);
    expect(model.submitted[0]).toHaveLength(MAX_BATCH_ITEMS);
    expect((await rows()).filter((row) => row.state === 'queued')).toHaveLength(1);
  });

  it('over the cap prepares and sends nothing', async () => {
    await queue(2);
    vi.mocked(assertUnderCap).mockRejectedValue(new LoopWait('cap'));
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(calls.prepared).toEqual([]);
    expect(model.submitted).toEqual([]);
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual(
      Array(2).fill(['queued', 0]),
    );
  });

  // Loop task 48: the batch is written down before it is sent, so a refused submit leaves its row,
  // closed, where it used to leave none. A 503 was not taken: nothing is counted as spent.
  it('endpoint trouble while submitting closes the row it wrote, counts nothing, leaves the items queued and sets the pause; while it is on nothing is prepared', async () => {
    await queue(2);
    model.trouble = true;
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect((await batches()).map((batch) => [batch.state, batch.provider_batch_id])).toEqual([
      ['failed', null],
    ]);
    expect(
      await fx.admin.execute(sql`select 1 from model_usage where workspace_id = ${fx.kenso}`),
    ).toHaveLength(0);
    expect((await rows()).map((row) => [row.state, row.attempts, row.batch_id])).toEqual(
      Array(2).fill(['queued', 0, null]),
    );
    expect(await pausedReason()).toBe('endpoint');
    expect(calls.prepared).toHaveLength(2);
    // The endpoint is back, and the pause is still on: this run reads and sends nothing.
    model.trouble = false;
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(calls.prepared).toHaveLength(2);
    expect(model.tries).toBe(1);
    // 30 minutes on the tick lifts the pause, and the next run submits and leaves it lifted.
    await later(30);
    await tick();
    expect(await pausedReason()).toBeNull();
    expect((await run()).submitted).toBe(2);
    expect(await pausedReason()).toBeNull();
  });

  it('a down endpoint costs one try in 30 minutes, with the tick every 5 minutes and the batch job every 10', async () => {
    await queue(3);
    model.trouble = true;
    for (let minute = 0; minute <= 35; minute += 5) {
      if (minute > 0) await later(5);
      await tick();
      if (minute % 10 === 0) await run();
    }
    expect(model.tries).toBe(2); // minute 0 and minute 30, not the four runs
    expect(calls.prepared).toHaveLength(6);
    expect(await pausedReason()).toBe('endpoint');
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual(
      Array(3).fill(['queued', 0]),
    );
  });

  // Loop task 48: the row is written before the submit, so the crash is now between the submit
  // and the provider's id. Its row holds the items until it is past the limit (batch-ledger.test.ts
  // has the money); then they are sent again, and the first batch is never polled, as before.
  it('a crash between the submit and the id is harmless: the row is never polled, and past the limit its items are sent again', async () => {
    await queue(1);
    model.afterSubmit = () => {
      throw new Error('the worker stopped here');
    };
    await run();
    model.afterSubmit = () => {};
    expect((await batches()).map((batch) => [batch.state, batch.provider_batch_id])).toEqual([
      ['submitted', null],
    ]);
    expect((await rows()).map((row) => row.state)).toEqual(['submitted']);
    expect(await run()).toEqual({ submitted: 0, applied: 0 }); // young: a submit may be under way
    now = new Date(now.getTime() + unsentMaxAgeMs(deps.env) + 1_000);
    expect((await run()).submitted).toBe(1);
    expect((await batches()).map((batch) => [batch.state, batch.provider_batch_id])).toEqual([
      ['failed', null],
      ['submitted', 'batch-2'],
    ]);
    model.status = { state: 'finished', results: [ok((await rows())[0]?.id ?? '')] };
    expect((await run()).applied).toBe(1);
    expect(model.polled).toEqual(['batch-2']);
    expect(calls.applied).toHaveLength(1);
  });

  it('sends nothing in direct mode or to an entry without a batch route', async () => {
    await queue(1);
    deps.env = endpointsEnv('none');
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    deps.env = endpointsEnv('openai');
    await fx.admin.execute(
      sql`update loop_settings set mode = 'direct' where workspace_id = ${fx.kenso}`,
    );
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(model.submitted).toEqual([]);
    expect(calls.prepared).toEqual([]);
  });

  it('a workspace with its own key submits and polls with it, never the server key, and the key is read only when there is work', async () => {
    const own = ['own', 'batch', 'key'].join('-'); // built at run time
    await putLoopSettings(fx.ctx, fx.asAdmin, { key: own });
    decrypted.length = 0;
    expect(await run()).toEqual({ submitted: 0, applied: 0 }); // nothing due, nothing in flight
    expect(decrypted).not.toContain(KEY_COLUMN);
    await queue(1);
    expect((await run()).submitted).toBe(1);
    expect(await run()).toEqual({ submitted: 0, applied: 0 }); // a poll
    expect(model.keys).toEqual([own, own]);
    expect(decrypted.filter((column) => column === KEY_COLUMN)).toHaveLength(2); // once a run, in the two runs with work
  });

  it('a draft item is stored whole, applied without a row to check, and not applied by a later poll', async () => {
    const draft = {
      workspaceId: fx.kenso,
      kind: 'edit' as const,
      nodeId: fx.folderId,
      privateTo: null,
      memoryIds: [],
    };
    draftsDue = [{ customId: `draft-${fx.folderId}`, kind: 'draft', draft }];
    expect(await run()).toEqual({ submitted: 1, applied: 0 });
    draftsDue = []; // task 12's dueDrafts leaves out a target that is in a submitted batch
    const [batch] = await batches();
    expect(batch).toMatchObject({
      kind: 'draft',
      items: [{ customId: `draft-${fx.folderId}`, kind: 'draft', draft, charsRead: 40 }],
    });
    model.status = { state: 'finished', results: [ok(`draft-${fx.folderId}`)] };
    expect(await run()).toEqual({ submitted: 0, applied: 1 });
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(calls.applied).toEqual([`draft-${fx.folderId}`]);
    expect(vi.mocked(recordUsage).mock.calls[0]?.[2]).toMatchObject({
      jobKind: 'draft',
      charsRead: 40,
      batch: true,
    });
  });
});

describe('polling and applying', () => {
  const submit = async (count: number) => {
    await queue(count);
    await run();
    return (await rows()).map((row) => row.id);
  };

  it('applies each result once on the submitted row, records usage once, and never polls a closed batch again', async () => {
    const [a, b] = await submit(2);
    model.status = { state: 'finished', results: [ok(a ?? ''), ok(b ?? ''), ok(a ?? '')] }; // a answered twice
    expect(await run()).toEqual({ submitted: 0, applied: 2 });
    expect(calls.applied.sort()).toEqual([a, b].sort());
    const [batch] = await batches();
    expect(batch?.state).toBe('finished');
    expect(batch?.finished_at).not.toBeNull();
    expect((await rows()).map((row) => row.state)).toEqual(['done', 'done']);
    expect(recordUsage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(recordUsage).mock.calls[0]?.[2]).toEqual({
      workspaceId: fx.kenso,
      jobKind: 'extract',
      endpoint: 'fake',
      model: 'fake-model',
      charsRead: 120,
      usage: USAGE,
      batch: true,
    });
    expect(await audits('loop.batch.finish', batch?.id)).toEqual([
      {
        resource_kind: 'workspace',
        resource_id: fx.kenso,
        detail: { batchId: batch?.id, kind: 'extract', items: 2, state: 'finished' },
      },
    ]);
    const polls = model.polled.length;
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect(model.polled).toHaveLength(polls);
    expect(calls.applied).toHaveLength(2);
    expect(recordUsage).toHaveBeenCalledTimes(2);
  });

  it('with the real extract kind a batch result is written to the submitted row, once, and nothing goes out again', async () => {
    expect(await tick()).toBe(1); // the source's row; no loop-extract in batch mode
    expect(fx.sent).toEqual([]);
    expect(await runBatches(deps)).toEqual({ submitted: 1, applied: 0 });
    const [row] = await rows();
    expect(row?.state).toBe('submitted');
    const answer = {
      items: [{ text: 'The Acme renewal moved to April.', quote: QUOTE, kind: 'fact' }],
    };
    model.status = { state: 'finished', results: [ok(row?.id ?? '', JSON.stringify(answer))] };
    expect(await runBatches(deps)).toEqual({ submitted: 0, applied: 1 });
    expect((await rows()).map((found) => [found.state, found.attempts])).toEqual([
      ['extracted', 0],
    ]);
    expect(fx.sent.map((job) => job.name)).toEqual(['loop-merge']);
    expect(await runBatches(deps)).toEqual({ submitted: 0, applied: 0 });
    expect(model.submitted).toHaveLength(1); // not sent a second time
  });

  it('skips a result for an extraction that is no longer submitted with this batch', async () => {
    const [a, b, c] = await submit(3);
    await fx.admin.execute(sql`update extractions set state = 'done' where id = ${a}`); // written already
    await fx.admin.execute(sql`update extractions set batch_id = null where id = ${c}`); // not this batch's any more
    model.status = {
      state: 'finished',
      results: [ok(a ?? ''), ok(b ?? ''), ok(c ?? ''), ok('00000000-0000-4000-8000-000000000000')],
    };
    vi.mocked(assertUnderCap).mockRejectedValue(new LoopWait('cap')); // this run submits nothing
    expect((await run()).applied).toBe(1);
    expect(calls.applied).toEqual([b]);
  });

  it('a wrong answer and a refused request go to fail once; an item with no result goes back to queued', async () => {
    const [a, b, c, d] = await submit(4);
    model.status = {
      state: 'finished',
      results: [
        ok(a ?? '', 'not json'),
        { customId: b ?? '', ok: false, errorKind: 'bad_request' },
        { customId: c ?? '', ok: false, errorKind: 'empty', usage: USAGE }, // answered 200 with nothing in it
      ],
    };
    vi.mocked(assertUnderCap).mockRejectedValue(new LoopWait('cap')); // so this run submits nothing and the rows can be read as left
    expect((await run()).applied).toBe(0);
    expect(calls.failed.sort()).toEqual(
      [
        [a, 'not_json'],
        [b, 'bad_request'],
        [c, 'empty'],
      ].sort(),
    );
    expect(calls.applied).toEqual([]);
    const after = Object.fromEntries((await rows()).map((row) => [row.id, row]));
    for (const id of [a, b, c])
      expect(after[id ?? '']).toMatchObject({ state: 'queued', attempts: 1 });
    expect(after[d ?? '']).toMatchObject({ state: 'queued', batch_id: null, attempts: 0 });
    expect(recordUsage).toHaveBeenCalledTimes(2); // the wrong answer and the empty one were paid for
  });

  it('endpoint trouble while polling leaves the batch as it is and sets the pause; a poll that gets through lifts it', async () => {
    await submit(1);
    model.trouble = true;
    expect(await run()).toEqual({ submitted: 0, applied: 0 });
    expect((await batches())[0]?.state).toBe('submitted');
    expect((await rows()).map((row) => [row.state, row.attempts])).toEqual([['submitted', 0]]);
    expect(await pausedReason()).toBe('endpoint');
    model.trouble = false;
    expect(await run()).toEqual({ submitted: 0, applied: 0 }); // still running at the provider
    expect(await pausedReason()).toBeNull();
  });

  it('a failed batch is closed as failed and its items go back to queued, then out again', async () => {
    await submit(2);
    model.status = { state: 'failed', results: [] };
    const result = await run();
    expect(result.applied).toBe(0);
    expect(result.submitted).toBe(2); // the same run sends them again
    const all = await batches();
    expect(all.map((batch) => batch.state)).toEqual(['failed', 'submitted']);
    expect(calls.failed).toEqual([]);
    expect((await rows()).map((row) => row.attempts)).toEqual([0, 0]);
    expect((await audits('loop.batch.finish', all[0]?.id))[0]?.detail).toMatchObject({
      state: 'failed',
    });
  });

  it('gives up a batch after 48 hours, and one whose endpoint left the list, without calling anyone', async () => {
    await submit(1);
    now = new Date(Date.now() + BATCH_MAX_AGE_MS + 60_000);
    await run();
    expect(model.polled).toEqual([]);
    expect((await batches())[0]?.state).toBe('failed');

    now = new Date();
    await fx.admin.execute(
      sql`update loop_batches set endpoint = 'gone' where workspace_id = ${fx.kenso} and state = 'submitted'`,
    );
    await run();
    expect(model.polled).toEqual([]);
    expect((await batches()).filter((batch) => batch.endpoint === 'gone')[0]?.state).toBe('failed');
  });

  it('a workspace switched to direct still gets the results of a batch in flight', async () => {
    const [a] = await submit(1);
    await fx.admin.execute(
      sql`update loop_settings set mode = 'direct' where workspace_id = ${fx.kenso}`,
    );
    model.status = { state: 'finished', results: [ok(a ?? '')] };
    expect(await run()).toEqual({ submitted: 0, applied: 1 });
  });
});

describe('who batches', () => {
  it('usesBatch is true only in batch mode on an entry with a batch route of its own shape, and reads no key', async () => {
    const state = await fx.state();
    expect(usesBatch(deps, state, 'extract')).toBe(true);
    // A workspace with its own key, asked as the tick asks: the key is not read, and it still batches.
    const keyless = { ...state, hasWorkspaceKey: true, workspaceKey: null };
    expect(pickEndpoint(deps, keyless)).toBeNull();
    expect(usesBatch(deps, keyless, 'extract')).toBe(true);
    deps.env = endpointsEnv('none');
    expect(usesBatch(deps, state, 'extract')).toBe(false);
    deps.env = endpointsEnv('anthropic'); // the entry's shape is openai
    expect(usesBatch(deps, state, 'extract')).toBe(false);
    deps.env = endpointsEnv('openai');
    expect(usesBatch(deps, { ...state, mode: 'direct' }, 'extract')).toBe(false);
  });

  it('a kind with an entry of its own (MODEL_BY_KIND) batches by that entry, and its batch goes there', async () => {
    const chosen = { ...(await fx.state()), endpoint: null }; // on the server's default chain
    const named = (own: ModelEndpoint['batch'], chain: ModelEndpoint['batch']) => ({
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) => ({
        ...entry,
        batch: entry.name === 'fake-two' ? own : chain,
      })),
      MODEL_BY_KIND: { extract: 'fake-two' },
    });
    deps.env = named('none', 'openai');
    expect(usesBatch(deps, chosen, 'extract')).toBe(false);
    expect(usesBatch(deps, chosen, 'draft')).toBe(true);
    deps.env = named('openai', 'none');
    expect(usesBatch(deps, chosen, 'extract')).toBe(true);
    expect(usesBatch(deps, chosen, 'draft')).toBe(false);
    // A workspace that chose its entry keeps it for the kind too.
    expect(usesBatch(deps, { ...chosen, endpoint: 'fake' }, 'extract')).toBe(false);

    await fx.admin.execute(
      sql`update loop_settings set endpoint = null where workspace_id = ${fx.kenso}`,
    );
    await queue(1);
    expect(await run()).toEqual({ submitted: 1, applied: 0 });
    const [batch] = await batches();
    expect(batch).toMatchObject({ kind: 'extract', endpoint: 'fake-two', state: 'submitted' });
    // Polled, applied and counted at the entry it went to.
    model.status = { state: 'finished', results: [ok((await rows())[0]?.id ?? '')] };
    expect(await run()).toEqual({ submitted: 0, applied: 1 });
    expect(vi.mocked(recordUsage).mock.calls.map(([, , row]) => row.endpoint)).toEqual([
      'fake-two',
    ]);
  });

  it('a kind whose own batch entry rests waits alone: the next kind still goes to its own entry', async () => {
    // extract and draft each on a batch entry of its own; the chain's entry has no batch route.
    const [chain, two] = fx.deps.env.MODEL_ENDPOINTS;
    deps.env = {
      ...fx.deps.env,
      MODEL_ENDPOINTS: [
        { ...(chain as ModelEndpoint), batch: 'none' },
        two as ModelEndpoint,
        { ...(two as ModelEndpoint), name: 'fake-three' },
      ],
      MODEL_BY_KIND: { extract: 'fake-two', draft: 'fake-three' },
    };
    await fx.admin.execute(
      sql`update loop_settings set endpoint = null where workspace_id = ${fx.kenso}`,
    );
    const draft = {
      workspaceId: fx.kenso,
      kind: 'edit' as const,
      nodeId: fx.folderId,
      privateTo: null,
      memoryIds: [],
    };
    await queue(1);
    draftsDue = [{ customId: `draft-${fx.folderId}`, kind: 'draft', draft }];
    const state = { ...(await fx.state()), endpoint: null };
    try {
      // The entry of extract rests: three failures in a row.
      for (let failure = 0; failure < 3; failure++) reportOutcome('fake-two', fx.kenso, false, now);
      expect(pickEndpoint(deps, state, { jobKind: 'extract' })?.endpoint.name).toBe('fake');
      expect(usesBatch(deps, state, 'extract')).toBe(true); // its rows stay the batch job's

      expect(await run()).toEqual({ submitted: 1, applied: 0 });
      expect(await batches()).toMatchObject([
        { kind: 'draft', endpoint: 'fake-three', state: 'submitted' },
      ]);
      expect(await rows()).toMatchObject([{ state: 'queued', batch_id: null }]);
    } finally {
      reportOutcome('fake-two', fx.kenso, true);
    }
    // Its rest over, the extraction goes to its own entry.
    draftsDue = [];
    expect(await run()).toEqual({ submitted: 1, applied: 0 });
    expect((await batches()).map((batch) => [batch.kind, batch.endpoint])).toEqual([
      ['draft', 'fake-three'],
      ['extract', 'fake-two'],
    ]);
  });

  it('the tick sends direct jobs at low priority when the entry has no batch route, and none when it has', async () => {
    expect(await tick()).toBe(1); // the fixture's source gets its row
    expect(fx.sent).toEqual([]);
    deps.env = endpointsEnv('none');
    await tick();
    const priorities = () =>
      fx.sent.map((job) => [job.name, (job.options as { priority?: number }).priority]);
    expect(priorities()).toEqual([['loop-extract', BULK_PRIORITY]]);
    // In direct mode the same row goes out at the usual priority.
    fx.sent.length = 0;
    await queueExtractions(deps, { ...(await fx.state()), mode: 'direct' });
    expect(priorities()).toEqual([['loop-extract', undefined]]);
  });
});

describe('the pause and its 30 minutes', () => {
  it('the tick keeps the pause of a batch workspace at 29 minutes and clears it at 30', async () => {
    await pause(29);
    await tick();
    expect(await pausedReason()).toBe('endpoint');
    await pause(30);
    await tick();
    expect(await pausedReason()).toBeNull();
  });

  it('a settings save that keeps the pause keeps its start; one that clears it moves updated_at as before', async () => {
    const age = async () =>
      (
        await fx.one<{ old: boolean }>(
          sql`select updated_at <= now() - interval '20 minutes' as old from loop_settings where workspace_id = ${fx.kenso}`,
        )
      ).old;
    await pause(20);
    expect((await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' })).pausedReason).toBe(
      'endpoint',
    );
    expect(await age()).toBe(true);
    expect(
      (await putLoopSettings(fx.ctx, fx.asAdmin, { monthlyCapCents: 600 })).pausedReason,
    ).toBeNull();
    expect(await age()).toBe(false);
  });

  // A merge is always a direct call, so a waiting workspace sends one.
  it('while the workspace waits for an endpoint the tick sends one loop-merge, for the row with the oldest updated_at, in both modes; with the pause off it sends them all', async () => {
    await queue(2);
    const [first, second] = await rows();
    // Both wait to merge; the second was touched longest ago.
    await fx.admin.execute(sql`update extractions set state = 'extracted',
        updated_at = now() - (case when id = ${second?.id} then 2 else 1 end) * interval '1 minute'
      where workspace_id = ${fx.kenso}`);
    const merges = () =>
      fx.sent.filter((job) => job.name === 'loop-merge').map((job) => job.data.extractionId);
    await pause(0);
    await tick();
    expect(merges()).toEqual([second?.id]);
    expect(await pausedReason()).toBe('endpoint'); // the batch path keeps a pause younger than 30 minutes
    fx.sent.length = 0;
    await queueExtractions(deps, { ...(await fx.state()), mode: 'direct' });
    expect(merges()).toEqual([second?.id]);
    // Direct mode with no queued row to probe cleared the pause: the next tick sends both.
    expect(await pausedReason()).toBeNull();
    fx.sent.length = 0;
    await tick();
    expect(merges().sort()).toEqual([first?.id, second?.id].sort());
    expect(
      fx.sent.every((job) => (job.options as { priority?: number }).priority === undefined),
    ).toBe(true);
  });
});
