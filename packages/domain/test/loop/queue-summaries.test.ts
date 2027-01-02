import { randomUUID } from 'node:crypto';
import {
  createMemoryObjectClient,
  createObjectFileStore,
  createQueue,
  FRESH_SUMMARY_PRIORITY,
  QUEUES,
} from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { queueSummaries } from '../../src/loop/tick/queue-summaries.ts';
import { loopTick } from '../../src/loop/tick.ts';
import type { LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
afterEach(async () => {
  await fx?.close();
});

const DAY = 24 * 60; // in minutes, as addSource's ageMinutes
const on = () => loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
const step = async (deps: LoopDeps = fx.deps) => queueSummaries(deps, await fx.state());
const queued = () =>
  fx.sent.filter((job) => job.name === 'loop-summarize').map((job) => job.data.sourceId);

/** A row that happened `days` ago and was stored `storedDays` ago. */
async function session(days: number, storedDays = days, kind = 'session') {
  const id = await fx.addSource(`user: session ${randomUUID()}\n`, {
    kind,
    ageMinutes: storedDays * DAY,
  });
  await fx.admin.execute(
    sql`update source_items set occurred_at = now() - make_interval(days => ${days}) where id = ${id}`,
  );
  return id;
}

/** A session held and stored `hours` ago. */
async function storedHoursAgo(hours: number) {
  const id = await fx.addSource(`user: session ${randomUUID()}\n`, { ageMinutes: hours * 60 });
  await fx.admin.execute(sql`update source_items set occurred_at = created_at where id = ${id}`);
  return id;
}
/** `deps` whose tick sends at most `tickSources` jobs. */
const few = (tickSources: number, deps: LoopDeps = fx.deps): LoopDeps => ({
  ...deps,
  env: { ...deps.env, LOOP_THRESHOLDS: { ...deps.env.LOOP_THRESHOLDS, tickSources } },
});
const summarized = async (ids: string[]) => {
  for (const id of ids) {
    await fx.admin.execute(sql`update source_items set summary_at = now() where id = ${id}`);
  }
};

it('sends nothing where the server switch is off', async () => {
  fx = await on();
  await session(175);
  expect(await step({ ...fx.deps, env: { ...fx.deps.env, TRANSCRIPT_RETENTION: 'off' } })).toBe(0);
  expect(queued()).toEqual([]);
});

it('sends the sessions stored in the last day first, newest first, then the rest nearest their removal date first, once each by their id', async () => {
  fx = await on();
  const y = await session(100); // goes in 80 days
  const w = await session(400, 10); // stored 10 days ago: goes 30 days after that, in 20 days
  const x = await session(170); // goes in 10 days
  const z = await session(175); // goes in 5 days
  const now = await session(0); // stored now: goes in 180 days, and is sent first
  // Held 200 days ago, stored 12 hours ago: goes in 30 days. Fresh too, and stored before now.
  const late = await session(200, 0.5);
  expect(await step()).toBe(6);
  expect(queued()).toEqual([now, late, z, x, w, y]);
  expect(fx.sent[0]?.data).toEqual({ workspaceId: fx.kenso, sourceId: now });
  // A fresh session's job goes before the backlog's waiting jobs; a backlog job keeps the default.
  expect(fx.sent.map((job) => job.options)).toEqual([
    ...[now, late].map((id) => ({ singletonKey: id, priority: FRESH_SUMMARY_PRIORITY })),
    ...[z, x, w, y].map((id) => ({ singletonKey: id })),
  ]);
});

it('picks the newest of a day of fresh sessions first, and the stored backlog nearest its removal date first', async () => {
  fx = await on();
  const backlog = [await session(175), await session(170)]; // go in 5 and 10 days
  // A day of fresh sessions, one stored every 3 hours: 23, 20, ... 2 hours ago.
  const day: string[] = [];
  for (let hours = 23; hours > 0; hours -= 3) day.push(await storedHoursAgo(hours));
  const newest = [...day].reverse();
  const fresh = (id: string) => ({ singletonKey: id, priority: FRESH_SUMMARY_PRIORITY });
  expect(await step(few(5))).toBe(5);
  expect(queued()).toEqual(newest.slice(0, 5));
  expect(fx.sent.map((job) => job.options)).toEqual(newest.slice(0, 5).map(fresh));

  // Those 5 summarized, the next tick: the 3 fresh left, newest first, then the backlog.
  await summarized(newest.slice(0, 5));
  fx.sent.length = 0;
  expect(await step(few(5))).toBe(5);
  expect(queued()).toEqual([...newest.slice(5), ...backlog]);
  expect(fx.sent.map((job) => job.options)).toEqual([
    ...newest.slice(5).map(fresh),
    ...backlog.map((id) => ({ singletonKey: id })),
  ]);
});

it('reads a session stored after the last tick behind no more than tickSources fresh jobs, on a real queue', async () => {
  fx = await on();
  const boss = createQueue(fx.database.workerUrl);
  await boss.start();
  try {
    const deps = few(5, { ...fx.deps, queue: boss });
    // One job per fetch, as the reader takes them: a batch comes back in no set order.
    const read = async (n: number) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const [job] = await boss.fetch<{ sourceId: string }>(QUEUES.loopSummarize);
        if (job) ids.push(job.data.sourceId);
      }
      return ids;
    };
    // A day of fresh sessions, one an hour: more than the reader finishes between two ticks.
    const day: string[] = [];
    for (let hours = 20; hours > 0; hours--) day.push(await storedHoursAgo(hours));
    const newest = [...day].reverse();
    expect(await step(deps)).toBe(5);
    // The reader finishes 3 of the 5 before the next tick, in the order the queue hands them out.
    expect(await read(3)).toEqual(newest.slice(0, 3));
    await summarized(newest.slice(0, 3));
    // A session stored now. The next tick picks it first, then the 2 whose jobs still wait (picked
    // again and not sent), then the next 2 newest.
    const now = await storedHoursAgo(0);
    expect(await step(deps)).toBe(3);
    // So 5 fresh jobs wait, tickSources, and the new session is read behind the 2 sent before it.
    expect(await read(6)).toEqual([...newest.slice(3, 5), now, ...newest.slice(5, 7)]);
  } finally {
    await boss.stop({ graceful: false });
  }
});

it('sends a session stored now before 300 stored sessions whose removal date comes sooner', async () => {
  fx = await on();
  const first = await session(175); // goes in 5 days
  // 299 more like it, stored as long ago.
  await fx.admin.execute(sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, content_enc, content_hash,
                              occurred_at, created_at)
    select gen_random_uuid(), workspace_id, kind, folder_node_id, content_enc,
           gen_random_uuid()::text, occurred_at, created_at
      from source_items, generate_series(1, 299)
     where id = ${first}`);
  const now = await session(0); // goes in 180 days
  // tickSources (200) of the 301 waiting.
  expect(await step()).toBe(200);
  expect(queued()[0]).toBe(now);
  expect(fx.sent[0]?.options).toEqual({ singletonKey: now, priority: FRESH_SUMMARY_PRIORITY });
  expect(fx.sent[1]?.options).toEqual({ singletonKey: queued()[1] });
});

it("fetches a fresh session's job before 50 backlog jobs sent before it, on a real queue", async () => {
  fx = await on();
  const boss = createQueue(fx.database.workerUrl);
  await boss.start();
  try {
    const deps = { ...fx.deps, queue: boss };
    const backlog: string[] = [];
    for (let n = 0; n < 50; n++) backlog.push(await session(170 - n)); // the first goes soonest
    expect(await step(deps)).toBe(50);
    // A later tick: the 50 still wait (the short queue answers null for them), the new one is sent.
    const now = await session(0);
    expect(await step(deps)).toBe(1);
    const [next] = await boss.fetch<{ sourceId: string }>(QUEUES.loopSummarize);
    expect(next?.data.sourceId).toBe(now);
    // Then the backlog in the order it was sent, which a job of the default priority would join.
    const [then] = await boss.fetch<{ sourceId: string }>(QUEUES.loopSummarize);
    expect(then?.data.sourceId).toBe(backlog[0]);
  } finally {
    await boss.stop({ graceful: false });
  }
});

it('passes over what does not wait for a summary, and a body this process cannot read', async () => {
  fx = await on();
  await session(175, 175, 'upload');
  const done = await session(175);
  const removed = await session(175);
  const inStore = await session(175);
  const kept = await session(175);
  await fx.admin.execute(sql`update source_items set summary_at = now() where id = ${done}`);
  await fx.admin.execute(
    sql`update source_items set content_removed_at = now() where id = ${removed}`,
  );
  await fx.admin.execute(
    sql`update source_items set content_enc = null, content_blob = ${randomUUID()} where id = ${inStore}`,
  );
  expect(await step()).toBe(1);
  expect(queued()).toEqual([kept]);

  fx.sent.length = 0;
  const store = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
  await step({ ...fx.deps, transcripts: store });
  expect(queued().sort()).toEqual([inStore, kept].sort());

  // Last: every source here is in this folder.
  fx.sent.length = 0;
  await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fx.folderId}`);
  expect(await step()).toBe(0);
});

it('leaves the room under the cap to the queued extractions first', async () => {
  fx = await on();
  for (const days of [175, 170, 165]) await session(days);
  // 4 cents is 40,000 micro-dollars. At the fake prices a summary is reserved at
  // 13,000 + 1,500 x 2 = 16,000 and a window at 14,000 + 2,000 x 2 = 18,000.
  await fx.admin.execute(
    sql`update loop_settings set monthly_cap_cents = 4 where workspace_id = ${fx.kenso}`,
  );
  expect(await step()).toBe(2);
  const waitingWindow = async () => {
    const id = await fx.addSource('An upload.', { kind: 'upload' });
    await fx.admin.execute(sql`
      insert into extractions (workspace_id, source_item_id, ordinal, state)
      values (${fx.kenso}, ${id}, 0, 'queued')`);
  };
  await waitingWindow();
  expect(await step()).toBe(1);
  await waitingWindow();
  expect(await step()).toBe(0);
});

it('reserves a summary and a queued extraction each at the prices of the entry its kind calls', async () => {
  fx = await on();
  for (const days of [175, 170, 165, 160, 155, 150]) await session(days);
  await fx.admin.execute(
    sql`update loop_settings set monthly_cap_cents = 4, endpoint = null where workspace_id = ${fx.kenso}`,
  );
  // fake-two at half the fake prices: a summary is 8,000 micro-dollars there, a window 9,000.
  const named = (MODEL_BY_KIND: LoopDeps['env']['MODEL_BY_KIND']): LoopDeps => ({
    ...fx.deps,
    env: {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) =>
        entry.name === 'fake-two'
          ? { ...entry, prices: { input: 0.5, cachedInput: 0.25, output: 1 } }
          : entry,
      ),
      MODEL_BY_KIND,
    },
  });
  expect(await step(named({}))).toBe(2); // 40,000 at 16,000 each
  expect(await step(named({ summarize: 'fake-two' }))).toBe(5); // at 8,000 each
  const id = await fx.addSource('An upload.', { kind: 'upload' });
  await fx.admin.execute(sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    values (${fx.kenso}, ${id}, 0, 'queued')`);
  // The window stays at the chain's 18,000: 22,000 left. With extract on fake-two too: 31,000.
  expect(await step(named({ summarize: 'fake-two' }))).toBe(2);
  expect(await step(named({ summarize: 'fake-two', extract: 'fake-two' }))).toBe(3);
});

it('waits a day after a try that made no summary, doubled for each counted try', async () => {
  fx = await on();
  // Nearest their removal date first, were they all sent.
  const triedAt = async (days: number, tries: number, hoursAgo: number) => {
    const id = await session(days);
    await fx.admin.execute(sql`
      update source_items
         set summary_tried_at = now() - make_interval(hours => ${hoursAgo}), summary_tries = ${tries}
       where id = ${id}`);
    return id;
  };
  await triedAt(179, 0, 1); // waits 1 day
  const dayOld = await triedAt(178, 0, 25);
  await triedAt(177, 2, 3 * 24); // waits 4 days
  const fiveDays = await triedAt(176, 2, 5 * 24);
  await triedAt(175, 9, 63 * 24); // waits 64 days at most
  const longAgo = await triedAt(174, 9, 65 * 24);
  const fresh = await session(165);
  expect(await step()).toBe(4);
  expect(queued()).toEqual([dayOld, fiveDays, longAgo, fresh]);
});

it('keeps a fresh session whose try made no summary out of the fresh queue: it comes back stored, at the default priority', async () => {
  fx = await on();
  const id = await storedHoursAgo(2);
  await fx.admin.execute(
    sql`update source_items set summary_tried_at = now() - interval '1 hour' where id = ${id}`,
  );
  expect(await step()).toBe(0);
  expect(queued()).toEqual([]);

  // A day on: stored 26 hours ago, no longer fresh, and its try 25 hours ago.
  await fx.admin.execute(sql`
    update source_items
       set created_at = now() - interval '26 hours', occurred_at = now() - interval '26 hours',
           summary_tried_at = now() - interval '25 hours'
     where id = ${id}`);
  expect(await step()).toBe(1);
  expect(queued()).toEqual([id]);
  expect(fx.sent.map((job) => job.options)).toEqual([{ singletonKey: id }]);
});

it('sends nothing while an erasure of the workspace is queued', async () => {
  fx = await on();
  await session(175);
  const [erasure] = await fx.admin.execute<{ id: string }>(sql`
    insert into erasures (workspace_id, requested_by, term_kind, state)
    values (${fx.kenso}, ${fx.adminId}, 'email', 'queued') returning id`);
  expect(await step()).toBe(0);
  expect(queued()).toEqual([]);

  await fx.admin.execute(
    sql`update erasures set state = 'done', finished_at = now() where id = ${erasure?.id}`,
  );
  expect(await step()).toBe(1);
});

it('sends nothing while the loop waits for an endpoint', async () => {
  fx = await on();
  await session(175);
  await fx.admin.execute(
    sql`update loop_settings set paused_reason = 'endpoint' where workspace_id = ${fx.kenso}`,
  );
  expect(await step()).toBe(0);
  expect(queued()).toEqual([]);
});

it('lets the room this month decide under a cap pause, as queueExtractions does', async () => {
  fx = await on();
  const id = await session(175);
  // A cap pause left over from last month: the month has room again, so the job may lift it.
  await fx.admin.execute(
    sql`update loop_settings set paused_reason = 'cap' where workspace_id = ${fx.kenso}`,
  );
  expect(await step()).toBe(1);
  expect(queued()).toEqual([id]);

  fx.sent.length = 0;
  await fx.admin.execute(
    sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
  );
  expect(await step()).toBe(0);
  expect(queued()).toEqual([]);
});

it('counts only the jobs sent, not a session whose job still waits', async () => {
  fx = await on();
  const waiting = await session(175);
  const fresh = await session(170);
  // pg-boss answers null for a singleton key whose job still waits on the short queue.
  const send = async (name: string, data: { sourceId: string }, options?: unknown) => {
    const id = await fx.deps.queue.send(name, data, options as never);
    return data.sourceId === waiting ? null : id;
  };
  const queue = { ...fx.deps.queue, send } as unknown as LoopDeps['queue'];
  expect(await step({ ...fx.deps, queue })).toBe(1);
  expect(queued()).toEqual([waiting, fresh]);
});

it("runs as the tick's last step", async () => {
  fx = await on();
  const id = await session(175);
  const report = await loopTick(fx.deps);
  expect(report.counts.queueSummaries).toBe(1);
  expect(queued()).toEqual([id]);
});
