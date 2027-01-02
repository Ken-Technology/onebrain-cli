// DEV-33675: a memory that waits gets its check once someone was shown it, and nothing works through
// the others. Search, recall and the brief record a `shown` (recordUse), opening a memory by its id a
// `read`; the rollup folds both into item_usage, and the tick reads events and counts.
import { BULK_PRIORITY } from '@onebrain/core';
import { type Caller, USAGE_EVENTS, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { CHECKS_PER_TICK, queueChecks } from '../../src/loop/tick/queue-checks.ts';
import { loopTick } from '../../src/loop/tick.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { search } from '../../src/search/search.ts';
import type { UsageEvent } from '../../src/types.ts';
import { recordUse } from '../../src/usage/record.ts';
import { rollupUsage } from '../../src/usage/rollup.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
afterEach(async () => {
  await fx?.close();
});

const checks = () => fx.sent.filter((job) => job.name === 'memory-verify');
const checksQueued = () => checks().map((job) => job.data.memoryId);

/** An import of `text` into clients/acme, made `ageMinutes` ago. */
async function imported(text: string, ageMinutes = 30): Promise<string> {
  const { memory } = await remember(fx.ctx, fx.asAdmin, {
    text,
    folder: 'clients/acme',
    source: { kind: 'import', ref: text },
  });
  await fx.admin.execute(sql`
    update memories set created_at = now() - make_interval(mins => ${ageMinutes}) where id = ${memory.id}`);
  return memory.id;
}

/** Records that `caller` used the memories: what search and the brief record of those they show. */
const show = (ids: string[], caller: Caller = fx.asA, event: UsageEvent = 'shown') =>
  withPrincipal(fx.ctx.db, caller, (tx) =>
    recordUse(
      tx,
      caller,
      ids.map((id) => ({ kind: 'memory', id, event })),
    ),
  );
const rollUp = () => rollupUsage({ db: fx.worker, keys: fx.deps.keys, env: fx.deps.env });
const tick = async (deps = fx.deps) => {
  fx.sent.length = 0;
  const queued = await queueChecks(deps, await fx.state());
  expect(checks()).toHaveLength(queued);
  return checksQueued();
};
const stateOf = async (id: string) =>
  (
    await fx.one<{ verify_state: string | null }>(
      sql`select verify_state from memories where id = ${id}`,
    )
  ).verify_state;
/** The month's spend at the workspace's cap, or room under it again. */
const atCap = (on: boolean) =>
  on
    ? fx.admin.execute(sql`
        insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
        values (${fx.kenso}, 'verify', 'fake', 'fake-model', 0, 0, 0, 5000000)`) // 500 cents
    : fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 5000 where workspace_id = ${fx.kenso}`,
      );

it('checks a memory once a search showed it to someone: not before, not for a script, and once', async () => {
  fx = await loopFixture({ calibrated: true });
  const id = await imported('Acme renews in March', 60 * 24 * 7);
  const unseen = await imported('Globex pays by bank transfer', 60 * 24 * 7);
  for (const memory of [id, unseen]) await fx.index({ kind: 'memory', id: memory });
  const ask = async (caller: Caller) =>
    (await search(fx.ctx, caller, { query: 'Acme renews', mode: 'words', limit: 1 })).data.map(
      (hit) => hit.id,
    );
  expect(await tick()).toEqual([]); // both wait, a week old

  // What an operator's script reads is shown to nobody.
  expect(await ask({ ...fx.asA, via: 'script' })).toEqual([id]);
  expect(await tick()).toEqual([]);

  expect(await ask(fx.asA)).toEqual([id]);
  fx.sent.length = 0;
  expect((await loopTick(fx.deps)).counts.queueChecks).toBe(1);
  expect(checksQueued()).toEqual([id]);

  await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: id });
  expect(await stateOf(id)).toBe('no_evidence'); // nothing to compare it with
  expect(await ask(fx.asB)).toEqual([id]); // shown again, to someone else
  expect(await tick()).toEqual([]);
  await rollUp();
  expect(await tick()).toEqual([]);
  expect(await stateOf(unseen)).toBe('waiting');
});

it('checks a memory someone opened by its id, which no search showed: not for a script', async () => {
  fx = await loopFixture({ calibrated: true });
  const id = await imported('Acme renews in March');
  const deps = { ...fx.deps, checkScans: new Map<string, number>() };
  await getMemory(fx.ctx, { ...fx.asA, via: 'script' }, { id });
  expect(await tick(deps)).toEqual([]); // the full read

  await getMemory(fx.ctx, fx.asA, { id });
  expect(await tick(deps)).toEqual([id]);
  await rollUp();
  expect(await tick(deps)).toEqual([id]); // counted since the full read
  expect(await tick()).toEqual([id]); // and by a full read
});

it('finds what was shown before too: its events counted, and deleted since', async () => {
  fx = await loopFixture({ calibrated: true });
  const shown = await imported('Acme renews in March');
  await show([shown]);
  await rollUp();
  expect(await tick()).toEqual([shown]);
  await fx.admin.execute(sql`delete from usage_events`); // pruneUsage, after 90 days
  expect(await tick()).toEqual([shown]);
});

it('queues nothing for a memory only cited, acted on or voted on: nobody was shown it', async () => {
  fx = await loopFixture({ calibrated: true });
  const id = await imported('Acme renews in March');
  for (const event of USAGE_EVENTS) {
    if (event !== 'shown' && event !== 'read') await show([id], fx.asA, event);
  }
  expect(await tick()).toEqual([]);
  await rollUp();
  expect(await tick()).toEqual([]);
});

it("queues all a busy hour showed, the last shown first, behind agents' own checks", async () => {
  fx = await loopFixture({ calibrated: true });
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await imported(`Acme fact number ${i}`, 500 - i));
  const fresh = await imported('Acme moved offices', 0); // shown in the minute it was saved
  await show(ids);
  await show(ids, fx.asB); // however often: one job
  await rollUp();
  await show([fresh]);
  const queued = await tick();
  expect(queued[0]).toBe(fresh);
  expect([...queued].sort()).toEqual([...ids, fresh].sort());
  for (const job of checks()) {
    expect(job.options).toEqual({ singletonKey: job.data.memoryId, priority: BULK_PRIORITY });
  }
});

it('takes the last shown when more wait than one tick queues', async () => {
  fx = await loopFixture({ calibrated: true });
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            source_tier, verify_state, created_at)
      select ${fx.kenso}, ${fx.folderId}, '\\x00', ${fx.adminId}, 'old-' || i, 4, 'waiting', now() - interval '1 year'
      from generate_series(1, ${CHECKS_PER_TICK}) as i returning id
    )
    insert into item_usage (workspace_id, item_kind, item_id, shown, updated_at)
    select ${fx.kenso}, 'memory', id, 1, now() - interval '1 month' from m`);
  const id = await imported('Acme renews in March');
  await show([id]);
  const deps = { ...fx.deps, checkScans: new Map<string, number>() };
  const queued = await tick(deps);
  expect(queued).toHaveLength(CHECKS_PER_TICK);
  expect(queued[0]).toBe(id);
  // The one left out is taken as soon as there is room, not an hour later.
  await fx.admin.execute(sql`
    update memories set verify_state = 'supported' where id = any(${`{${queued.join(',')}}`}::uuid[])`);
  expect(await tick(deps)).toHaveLength(1);
});

it('queues nothing while the verifier would wait: at the cap, or with no calibration', async () => {
  fx = await loopFixture({ calibrated: true });
  await show([await imported('Acme renews in March')]);
  await atCap(true);
  expect(await tick()).toEqual([]);
  await fx.close();

  fx = await loopFixture(); // no calibration
  await show([await imported('Acme renews in March')]);
  expect(await tick()).toEqual([]);
});

it('queues what was held at the cap once there is room, shown or not: its own check was due', async () => {
  fx = await loopFixture({ calibrated: true });
  const [held, waits] = [await imported('Acme renews in March'), await imported('Acme moved')];
  await atCap(true);
  await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: held }); // as an agent's save sends it
  expect(await stateOf(held)).toBe('capped');
  expect(await tick()).toEqual([]);
  await atCap(false);

  expect(await tick()).toEqual([held]);
  expect(await stateOf(waits)).toBe('waiting');
});

it("between two full reads, an hour apart, the worker's tick takes what was shown since the last", async () => {
  fx = await loopFixture({ calibrated: true });
  const deps = { ...fx.deps, checkScans: new Map<string, number>() };
  const [long, held, now] = [
    await imported('Acme renews in March'),
    await imported('Acme moved'),
    await imported('Acme pays monthly'),
  ];
  // Shown last month, and one the cap held: the full read's.
  await show([long]);
  await rollUp();
  await fx.admin.execute(sql`update item_usage set updated_at = now() - interval '1 month'`);
  await fx.admin.execute(sql`update memories set verify_state = 'capped' where id = ${held}`);
  expect((await tick(deps)).sort()).toEqual([long, held].sort());
  expect(await tick(deps)).toEqual([]);

  // One shown since is taken at once, before the rollup and after it, and while it waits.
  await show([now]);
  expect(await tick(deps)).toEqual([now]);
  await rollUp();
  expect(await tick(deps)).toEqual([now]);
  await fx.admin.execute(sql`update memories set verify_state = 'supported' where id = ${now}`);
  expect(await tick(deps)).toEqual([]);

  const start = fx.clock.now.getTime();
  fx.clock.now = new Date(start + 54 * 60_000);
  expect(await tick(deps)).toEqual([]);
  fx.clock.now = new Date(start + 55 * 60_000);
  expect((await tick(deps)).sort()).toEqual([long, held].sort());

  // The first tick that may check again after the cap reads all, whatever the time.
  await atCap(true);
  expect(await tick(deps)).toEqual([]);
  await atCap(false);
  expect((await tick(deps)).sort()).toEqual([long, held].sort());
});

it('takes what a rollup stamped up to 10 minutes before the last full read and saved after it', async () => {
  fx = await loopFixture({ calibrated: true });
  const deps = { ...fx.deps, checkScans: new Map<string, number>() };
  const [late, older] = [await imported('Acme renews in March'), await imported('Acme moved')];
  expect(await tick(deps)).toEqual([]); // the full read, while the rollup is still open
  await show([late, older]);
  await rollUp();
  const stamp = (id: string, minutes: number) =>
    fx.admin.execute(sql`
      update item_usage set updated_at = ${new Date(fx.clock.now.getTime() - minutes * 60_000).toISOString()}
      where item_id = ${id}`);
  await stamp(late, 9);
  await stamp(older, 11); // the next full read's
  expect(await tick(deps)).toEqual([late]);
});

it('reads only the workspace it was asked for', async () => {
  fx = await loopFixture({ calibrated: true });
  const id = await imported('Acme renews in March');
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown) values (${fx.other}, 'memory', ${id}, 1)`);
  await fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
    values (${fx.other}, 'memory', ${id}, ${fx.a}, 'shown'), (${fx.kenso}, 'file', ${id}, ${fx.a}, 'shown')`);
  expect(await tick()).toEqual([]);
});
