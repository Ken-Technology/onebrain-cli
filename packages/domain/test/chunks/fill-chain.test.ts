// Task 38, fix C: a sweep whose fill work runs out of time with chunks still missing, having
// embedded at least one, queues the next sweep at once, so passes follow each other instead of
// waiting 15 minutes for the schedule. A pass that embeds nothing leaves the retry to the schedule.
import { NEXT_SWEEP_KEY, type PgBoss, QUEUES, queueNextSweep } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let worker: PgBoss; // the worker's queue: queues and fetches rebuild-index jobs as onebrain_worker
beforeAll(async () => {
  fx = await setup();
  worker = await fx.queue('worker');
});
afterAll(() => fx?.close());

/**
 * A short pass, for the test: the sweep's fill stops at the first text after it, on the local
 * model (task 39: the deadline is checked between texts).
 */
const PASS_MS = 2_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The fixture's embedder, slower than a whole pass on every text: one text a pass. */
const slowDeps = (): IndexDeps => ({
  ...fx.deps,
  embed: async (text, kind) => {
    await sleep(PASS_MS + 100);
    return fx.deps.embed(text, kind);
  },
});
const sweep = (deps: IndexDeps) =>
  sweepIndex({ ...deps, queue: worker }, undefined, { passMs: PASS_MS });

/** `count` memories chunked by bulk jobs, so none has a vector, and old enough for the fill. */
const backlog = async (count: number) => {
  for (let i = 0; i < count; i++) {
    const id = await fx.addMemory(`An imported puffin fact, number ${i}`, null);
    await indexOwner(fx.deps, {
      workspaceId: fx.kenso,
      ownerKind: 'memory',
      ownerId: id,
      bulk: true,
    });
  }
  await fx.settle();
};
const missing = async () =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from chunks c where c.workspace_id = ${fx.kenso}
        and octet_length(c.text_enc) > 31
        and not exists (select 1 from chunk_embeddings e where e.chunk_id = c.id)`)
  )[0]?.n;
/** The rebuild-index jobs waiting, as the admin reads pgboss.job. */
const waiting = async () =>
  (
    await fx.admin.execute<{ data: unknown; singleton_key: string | null }>(sql`
      select data, singleton_key from pgboss.job
      where name = ${QUEUES.rebuildIndex} and state in ('created', 'retry')`)
  ).map((row) => ({ ...row }));

describe('a fill backlog larger than one pass', () => {
  it('is filled by passes that follow each other, with no scheduled sweep in between', async () => {
    await backlog(3);
    expect(await missing()).toBe(3);
    const deps = slowDeps();

    // The first pass, as the schedule starts it: one text, then out of time with 2 missing.
    await sweep(deps);
    const left = [await missing()];
    // Then each pass the queue holds, fetched as the worker fetches, until none waits.
    for (;;) {
      expect((await waiting()).length).toBeLessThanOrEqual(1);
      const [job] = await worker.fetch(QUEUES.rebuildIndex);
      if (!job) break;
      // A full pass (DEV-16064): the backlog fills to its end, however old it gets.
      expect(job.data).toEqual({ sweep: true, full: true });
      await sweep(deps);
      await worker.complete(QUEUES.rebuildIndex, job.id);
      left.push(await missing());
    }
    // The third pass took the last one, out of time again, so a fourth ran: it embedded nothing,
    // so it queued no fifth.
    expect(left).toEqual([2, 1, 0, 0]);
  });
});

describe('a pass that embeds nothing', () => {
  it('queues no further pass: the schedule is the retry', async () => {
    await backlog(3);
    const refusing: IndexDeps = {
      ...fx.deps,
      embed: async () => {
        throw new Error('The model is not ready');
      },
    };
    await sweep(refusing);
    expect(await missing()).toBe(3);
    expect(await waiting()).toEqual([]);
    // A pass that does embed, and takes all of it, queues none either.
    await sweep(fx.deps);
    expect(await missing()).toBe(0);
    expect(await waiting()).toEqual([]);
  });
});

describe('the next pass', () => {
  it('waits at most once, whoever queues it, and once it runs the next can be queued', async () => {
    await backlog(5);
    const deps = slowDeps();
    // Two passes run out of time before either's next pass is fetched: one waits.
    await sweep(deps);
    await sweep(deps);
    expect(await waiting()).toEqual([
      { data: { sweep: true, full: true }, singleton_key: NEXT_SWEEP_KEY },
    ]);
    await queueNextSweep(worker);
    expect(await waiting()).toHaveLength(1);
    // While it runs, its own end queues the one after it; still one waits.
    const [job] = await worker.fetch(QUEUES.rebuildIndex);
    expect(job).toBeDefined();
    expect(await waiting()).toEqual([]);
    await sweep(deps);
    expect(await waiting()).toHaveLength(1);
    await worker.complete(QUEUES.rebuildIndex, job?.id as string);
  });
});
