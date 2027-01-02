// DEV-32621: a stored session is read when it arrives, not at the next tick. createSource sends one
// loop-source job after its commit, the job makes the extraction row the tick would make and sends
// loop-extract for it at once, and the first read of a long source sends its further windows.
import { randomUUID } from 'node:crypto';
import {
  BULK_PRIORITY,
  FRESH_EXTRACT_PRIORITY,
  type JobInserter,
  loadEnv,
  QUEUES,
} from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareExtraction, runExtraction } from '../../src/loop/extract.ts';
import { queueSource, runSource } from '../../src/loop/queue-source.ts';
import { thresholds } from '../../src/loop/thresholds.ts';
import { cutWindows } from '../../src/loop/windows.ts';
import { reportOutcome } from '../../src/models/chain.ts';
import { createSource } from '../../src/sources/create.ts';
import type { Ctx, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
let small: LoopDeps; // the fixture's deps, with windows of 100 tokens (400 characters)
/** Each job as it was sent, and whether the row it names was committed and as it should be then. */
const sent: { name: string; data: Record<string, string>; options?: unknown; ready: boolean }[] =
  [];
let failSends = false;
/** The next sends that fail, one each; the ones after them go out. */
let failNext = 0;

const ready = async (name: string, data: Record<string, string>) => {
  if (name === QUEUES.loopSource) {
    const found = await fx.admin.execute(
      sql`select 1 from source_items where id = ${data.sourceId}`,
    );
    return found.length === 1;
  }
  if (name === QUEUES.loopExtract) {
    const found = await fx.admin.execute<{ state: string }>(
      sql`select state from extractions where id = ${data.extractionId}`,
    );
    return found[0]?.state === 'queued';
  }
  return true;
};
const queue = {
  send: async (name: string, data: Record<string, string>, options?: unknown) => {
    if (failSends || failNext-- > 0) throw new Error('the queue is down');
    sent.push({ name, data, options, ready: await ready(name, data) });
    return 'job-id';
  },
  insert: async () => null,
} as unknown as JobInserter;

beforeAll(async () => {
  fx = await loopFixture();
  small = {
    ...fx.deps,
    queue,
    env: loadEnv({
      EMBEDDINGS: 'fake',
      MODEL_ENDPOINTS: JSON.stringify(fx.deps.env.MODEL_ENDPOINTS),
      MODEL_DEFAULT: 'fake',
      MODEL_ALLOW_PRIVATE: 'true',
      LOOP_THRESHOLDS: JSON.stringify({ windowTokens: 100 }),
    }),
  };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`
    update loop_settings set enabled = true, mode = 'direct', paused_reason = null,
      enabled_at = now() - interval '1 minute'
    where workspace_id = ${fx.kenso}`);
  sent.length = 0;
  failSends = false;
  failNext = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
});

const ctx = (): Ctx => ({ ...fx.ctx, queue });
const deps = (): LoopDeps => ({ ...fx.deps, queue });
/** `from` in batch mode on an endpoint with this batch route: `none` runs as direct calls. */
const batchMode = async (from: LoopDeps, batch: 'openai' | 'none'): Promise<LoopDeps> => {
  await fx.admin.execute(
    sql`update loop_settings set mode = 'batch' where workspace_id = ${fx.kenso}`,
  );
  const endpoints = from.env.MODEL_ENDPOINTS.map((endpoint) => ({ ...endpoint, batch }));
  return { ...from, env: { ...from.env, MODEL_ENDPOINTS: endpoints } };
};
const capture = (content: string, kind: 'session' | 'upload' = 'session') =>
  createSource(ctx(), fx.asA, { kind, folder: 'clients/acme', content });
const rowsOf = (sourceId: string) =>
  fx.admin.execute<{ id: string; ordinal: number; state: string }>(sql`
    select id, ordinal, state from extractions where source_item_id = ${sourceId} order by ordinal`);
const extracts = () => sent.filter((job) => job.name === QUEUES.loopExtract);
const fresh = (extractionId: string) => ({
  name: QUEUES.loopExtract,
  data: { workspaceId: fx.kenso, extractionId },
  options: { singletonKey: extractionId, priority: FRESH_EXTRACT_PRIORITY },
  ready: true,
});
// Three messages of about 300 characters: three windows of 100 tokens, one message each.
const LONG = [
  `user: ${'Acme moves its renewal from March to April this year. '.repeat(5).trim()}`,
  `assistant: ${'Noted, the Acme renewal is in April and the tier stays Growth. '.repeat(5).trim()}`,
  `user: ${'Globex pays by card from next month, its invoices go to finance. '.repeat(5).trim()}`,
].join('\n');

describe('createSource', () => {
  it('sends one loop-source job for a new session or upload, after the commit, and none for a duplicate', async () => {
    const session = await capture('user: Acme renews in April.\n');
    const upload = await capture('# Acme\nThe renewal is in April.\n', 'upload');
    expect(sent).toEqual(
      [session, upload].map((source) => ({
        name: QUEUES.loopSource,
        data: { workspaceId: fx.kenso, sourceId: source.id },
        options: { singletonKey: source.id },
        ready: true,
      })),
    );
    sent.length = 0;
    const again = await capture('user: Acme renews in April.\n');
    expect(again).toMatchObject({ id: session.id, duplicate: true });
    expect(sent).toEqual([]);
  });

  it('stores the source when the send fails, and says so in the log without the content', async () => {
    failSends = true;
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const source = await capture('user: Globex pays by card.\n');
      expect(source.duplicate).toBe(false);
      expect(
        await fx.admin.execute(sql`select 1 from source_items where id = ${source.id}`),
      ).toHaveLength(1);
      expect(sent).toEqual([]);
      const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(logged).toContain('Could not queue the new source');
      expect(logged).not.toContain('Globex');
    } finally {
      warn.mockRestore();
    }
  });

  it('queueSource sends with the source id as its singleton key', async () => {
    const sourceId = randomUUID();
    await queueSource(ctx(), fx.kenso, sourceId);
    expect(sent.map(({ name, data, options }) => ({ name, data, options }))).toEqual([
      {
        name: QUEUES.loopSource,
        data: { workspaceId: fx.kenso, sourceId },
        options: { singletonKey: sourceId },
      },
    ]);
  });
});

describe('runSource', () => {
  it('makes the extraction row the tick would make and sends loop-extract for it at once, ahead of a backlog', async () => {
    const sourceId = await fx.addSource('user: Acme renews in April.\n');
    expect(await runSource(deps(), fx.kenso, sourceId)).toBe(1);
    const [row] = await rowsOf(sourceId);
    expect(row).toMatchObject({ ordinal: 0, state: 'queued' });
    expect(sent).toEqual([fresh(row?.id as string)]);
  });

  it('two jobs for one source make one row and one send', async () => {
    const sourceId = await fx.addSource('user: Acme renews in April.\n');
    const made = await Promise.all([
      runSource(deps(), fx.kenso, sourceId),
      runSource(deps(), fx.kenso, sourceId),
    ]);
    expect(made.sort()).toEqual([0, 1]);
    expect(await rowsOf(sourceId)).toHaveLength(1);
    expect(extracts()).toHaveLength(1);
    // And after the tick made it: nothing more.
    expect(await runSource(deps(), fx.kenso, sourceId)).toBe(0);
    expect(extracts()).toHaveLength(1);
  });

  it('does nothing with the loop off, with no endpoint, for a source older than the switch-on, of another kind, or of another workspace', async () => {
    const sourceId = await fx.addSource('user: Acme renews in April.\n');
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`,
    );
    expect(await runSource(deps(), fx.kenso, sourceId)).toBe(0);
    await fx.admin.execute(
      sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`,
    );

    const key = process.env.FAKE_MODEL_KEY;
    delete process.env.FAKE_MODEL_KEY;
    try {
      expect(await runSource(deps(), fx.kenso, sourceId)).toBe(0);
    } finally {
      process.env.FAKE_MODEL_KEY = key;
    }

    const old = await fx.addSource('user: an old session.\n', { ageMinutes: 600 });
    const saved = await fx.addSource('A saved memory.', { kind: 'agent_save' });
    for (const id of [old, saved]) expect(await runSource(deps(), fx.kenso, id)).toBe(0);
    // A job that names its source under another workspace finds nothing there.
    expect(await runSource(deps(), fx.other, sourceId)).toBe(0);

    const rows = await fx.admin.execute(
      sql`select 1 from extractions where workspace_id = ${fx.kenso}`,
    );
    expect(rows).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('while the workspace waits for an endpoint or the cap, makes the row and sends nothing: the tick probes', async () => {
    for (const reason of ['endpoint', 'cap']) {
      await fx.admin.execute(
        sql`update loop_settings set paused_reason = ${reason} where workspace_id = ${fx.kenso}`,
      );
      const sourceId = await fx.addSource(`user: Acme renews in April (${reason}).\n`);
      expect(await runSource(deps(), fx.kenso, sourceId)).toBe(1);
      expect(await rowsOf(sourceId)).toHaveLength(1);
      expect(sent).toEqual([]);
    }
  });

  it('while the endpoint rests after failures in a row, makes the row, and no call goes out', async () => {
    for (let i = 0; i < 3; i++) reportOutcome('fake', fx.kenso, false);
    try {
      const sourceId = await fx.addSource('user: Acme renews in April.\n');
      expect(await runSource(deps(), fx.kenso, sourceId)).toBe(1);
      // As the worker runs each job it was sent.
      for (const job of extracts()) {
        await runExtraction(deps(), job.data as { workspaceId: string; extractionId: string });
      }
      expect(fx.provider.calls).toHaveLength(0);
      expect(await rowsOf(sourceId)).toMatchObject([{ ordinal: 0, state: 'queued' }]);
    } finally {
      reportOutcome('fake', fx.kenso, true);
    }
  });

  it('in batch mode makes the row for the batch job and sends nothing', async () => {
    const batching = await batchMode(deps(), 'openai');
    const sourceId = await fx.addSource('user: Acme renews in April.\n');
    expect(await runSource(batching, fx.kenso, sourceId)).toBe(1);
    expect(await rowsOf(sourceId)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('in batch mode on an endpoint with no batch route sends loop-extract at once, as in direct mode', async () => {
    const unbatched = await batchMode(deps(), 'none');
    const sourceId = await fx.addSource('user: Acme renews in April.\n');
    expect(await runSource(unbatched, fx.kenso, sourceId)).toBe(1);
    const [row] = await rowsOf(sourceId);
    expect(sent).toEqual([fresh(row?.id as string)]);
  });
});

describe('the further windows of a long source', () => {
  it('three windows: three loop-extract jobs and three calls, with no tick', async () => {
    expect(cutWindows({ kind: 'session', text: LONG }, thresholds(small.env))).toHaveLength(3);
    const sourceId = await fx.addSource(LONG);
    expect(await runSource(small, fx.kenso, sourceId)).toBe(1);
    const [first] = await rowsOf(sourceId);
    expect(extracts()).toEqual([fresh(first?.id as string)]);

    // As the worker runs each job it was sent.
    for (let next = 0; next < extracts().length; next++) {
      const job = extracts()[next];
      await runExtraction(small, job?.data as { workspaceId: string; extractionId: string });
    }
    const rows = await rowsOf(sourceId);
    expect(rows.map((row) => [row.ordinal, row.state])).toEqual([
      [0, 'done'],
      [1, 'done'],
      [2, 'done'],
    ]);
    expect(extracts()).toEqual(rows.map((row) => fresh(row.id)));
    expect(fx.provider.calls).toHaveLength(3);
  });

  it('sends the further windows of a source from the backlog at the priority the tick gives it', async () => {
    const backlog = async (from: LoopDeps) => {
      const sourceId = await fx.addSource(
        LONG.replaceAll('Globex', from.env.MODEL_ENDPOINTS[0]?.batch ?? ''),
      );
      await fx.admin.execute(
        sql`update loop_settings set enabled_at = now() - interval '3 days' where workspace_id = ${fx.kenso}`,
      );
      await fx.admin.execute(
        sql`update source_items set created_at = now() - interval '2 days' where id = ${sourceId}`,
      );
      await runSource(from, fx.kenso, sourceId);
      sent.length = 0;
      const [first] = await rowsOf(sourceId);
      await runExtraction(from, { workspaceId: fx.kenso, extractionId: first?.id as string });
      return (await rowsOf(sourceId)).slice(1);
    };
    const further = await backlog(small);
    expect(further).toHaveLength(2);
    expect(extracts().map((job) => job.options)).toEqual(
      further.map((row) => ({ singletonKey: row.id })),
    );
    // Batch mode on an endpoint with no batch route: behind everything, as the tick sends it.
    const bulk = await backlog(await batchMode(small, 'none'));
    expect(bulk).toHaveLength(2);
    expect(extracts().map((job) => job.options)).toEqual(
      bulk.map((row) => ({ singletonKey: row.id, priority: BULK_PRIORITY })),
    );
  });

  it('while the workspace waits for an endpoint, the probe of a first window adds the rows and sends nothing', async () => {
    const sourceId = await fx.addSource(LONG);
    await runSource(small, fx.kenso, sourceId);
    sent.length = 0;
    await fx.admin.execute(
      sql`update loop_settings set paused_reason = 'endpoint' where workspace_id = ${fx.kenso}`,
    );
    const [first] = await rowsOf(sourceId);
    await runExtraction(small, { workspaceId: fx.kenso, extractionId: first?.id as string });
    expect(await rowsOf(sourceId)).toHaveLength(3);
    expect(sent).toEqual([]);
  });

  it('in batch mode the batch path adds the rows and sends nothing', async () => {
    const batching = await batchMode(small, 'openai');
    const sourceId = await fx.addSource(LONG);
    await runSource(batching, fx.kenso, sourceId);
    const [first] = await rowsOf(sourceId);
    expect(await prepareExtraction(batching, first?.id as string)).not.toBeNull();
    expect(await rowsOf(sourceId)).toHaveLength(3);
    expect(sent).toEqual([]);
  });

  it('a direct job left over in batch mode leaves the further windows to the batch job, and sends them when the endpoint has no batch route', async () => {
    for (const [batch, jobs] of [
      ['openai', 0],
      ['none', 2],
    ] as const) {
      const from = await batchMode(small, batch);
      const sourceId = await fx.addSource(
        LONG.replaceAll('Globex', from.env.MODEL_ENDPOINTS[0]?.batch ?? ''),
      );
      await runSource(from, fx.kenso, sourceId);
      sent.length = 0;
      const [first] = await rowsOf(sourceId);
      await runExtraction(from, { workspaceId: fx.kenso, extractionId: first?.id as string });
      const further = (await rowsOf(sourceId)).slice(1);
      expect(further).toHaveLength(2);
      expect(extracts()).toHaveLength(jobs);
      expect(extracts()).toEqual(further.slice(0, jobs).map((row) => fresh(row.id)));
    }
  });

  it('one failed send leaves that window to the tick and still sends the others', async () => {
    const sourceId = await fx.addSource(LONG);
    await runSource(small, fx.kenso, sourceId);
    sent.length = 0;
    failNext = 1;
    const [first] = await rowsOf(sourceId);
    await runExtraction(small, { workspaceId: fx.kenso, extractionId: first?.id as string });
    const rows = await rowsOf(sourceId);
    expect(rows.map((row) => row.state)).toEqual(['done', 'queued', 'queued']);
    expect(extracts()).toEqual([fresh(rows[2]?.id as string)]);
  });
});
