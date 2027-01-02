import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneUsage, rollupUsage } from '../../src/usage/rollup.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from usage_events`);
  await fx.admin.execute(sql`delete from item_usage`);
});

type Event = {
  kind?: 'memory' | 'file' | 'skill';
  item: string;
  who: string;
  event: string;
  daysAgo?: number;
  rolled?: boolean;
  workspace?: string;
};
/** One use event as recordUse writes it, with the time and state the test needs. */
const plant = (e: Event) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at, rolled_at)
    values (${e.workspace ?? fx.kenso}, ${e.kind ?? 'memory'}, ${e.item}, ${e.who}, ${e.event},
            now() - make_interval(days => ${e.daysAgo ?? 0}),
            ${e.rolled ? sql`now()` : sql`null`})`);
const run = (limits?: { passRows: number; runRows: number }) =>
  rollupUsage({ db: fx.deps.db, keys: fx.deps.keys, env: fx.deps.env }, limits);
type UsageRow = {
  item_kind: string;
  shown: number;
  reads: number;
  cited: number;
  acted_ok: number;
  acted_failed: number;
  useful: number;
  wrong: number;
  not_relevant: number;
  principals: string[];
  reach: number;
  wrong_principals: string[];
  last_used_at: Date | null;
};
const usage = async (item: string, workspace = fx.kenso) => {
  const [row] = await fx.admin.execute<UsageRow>(sql`
    select item_kind, shown, reads, cited, acted_ok, acted_failed, useful, wrong, not_relevant,
           principals, reach, wrong_principals, last_used_at
      from item_usage where workspace_id = ${workspace} and item_id = ${item}`);
  return row;
};
/** `n` rolled events of a workspace, 91 days old, each on an item of its own. */
const plantOld = (n: number, workspace = fx.kenso) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at, rolled_at)
    select ${workspace}, 'memory', gen_random_uuid(), gen_random_uuid(), 'shown',
           now() - interval '91 days', now() - interval '91 days'
      from generate_series(1, ${n}::int)`);
const left = async (workspace = fx.kenso) =>
  (
    await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from usage_events where workspace_id = ${workspace}`,
    )
  )[0]?.n;
const unrolled = async () =>
  (
    await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from usage_events where rolled_at is null`,
    )
  )[0]?.n;

describe('rollupUsage', () => {
  it('marks the events a release before 0.4.0 wrote as rolled and counts them nowhere', async () => {
    const [item, who] = [randomUUID(), randomUUID()];
    await plant({ item, who, event: 'acted_ok' });
    await plant({ item, who, event: 'acted_failed' });
    expect(await run()).toEqual({ workspaces: 1, events: 2 });
    expect(await usage(item)).toBeUndefined();
    expect(await unrolled()).toBe(0);
  });

  it('folds each event into its counter, one row per item', async () => {
    const [item, p1, p2] = [randomUUID(), randomUUID(), randomUUID()];
    for (const event of [
      'shown',
      'shown',
      'read',
      'read',
      'cited',
      'acted_ok',
      'acted_failed',
      'feedback_useful',
      'feedback_wrong',
      'feedback_not_relevant',
    ]) {
      await plant({ item, who: event === 'read' ? p2 : p1, event });
    }
    expect(await run()).toEqual({ workspaces: 1, events: 10 });
    expect(await usage(item)).toMatchObject({
      item_kind: 'memory',
      shown: 2,
      reads: 2,
      cited: 1,
      acted_ok: 0,
      acted_failed: 0,
      useful: 1,
      wrong: 1,
      not_relevant: 1,
      reach: 1,
      principals: [p2],
      wrong_principals: [p1],
    });
    expect(await unrolled()).toBe(0);
  });

  it('counts nothing twice: a second run adds only the new events', async () => {
    const [item, who] = [randomUUID(), randomUUID()];
    await plant({ item, who, event: 'read' });
    await run();
    expect(await run()).toEqual({ workspaces: 0, events: 0 });
    await plant({ item, who, event: 'read' });
    await plant({ item, who, event: 'shown' });
    expect(await run()).toEqual({ workspaces: 1, events: 2 });
    expect(await usage(item)).toMatchObject({ reads: 2, shown: 1, reach: 1 });
  });

  it('keeps a kind apart: a file and a skill with one id are two rows', async () => {
    const [node, who] = [randomUUID(), randomUUID()];
    await plant({ kind: 'file', item: node, who, event: 'read' });
    await plant({ kind: 'skill', item: node, who, event: 'read' });
    await plant({ kind: 'skill', item: node, who, event: 'read' });
    await run();
    const rows = await fx.admin.execute<{ item_kind: string; reads: number }>(sql`
      select item_kind, reads from item_usage where item_id = ${node} order by item_kind`);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { item_kind: 'file', reads: 1 },
      { item_kind: 'skill', reads: 2 },
    ]);
  });

  it('counts a principal toward reach once, across runs, and only for a read', async () => {
    const [item, reader, viewer, judge, loop] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    await plant({ item, who: reader, event: 'read' });
    await plant({ item, who: viewer, event: 'shown' });
    await plant({ item, who: judge, event: 'feedback_useful' });
    await plant({ item, who: loop, event: 'cited' }); // the one-brain agent's citation: no reach
    await run();
    expect(await usage(item)).toMatchObject({ reach: 1, principals: [reader] });
    await plant({ item, who: viewer, event: 'read' });
    await run();
    expect(await usage(item)).toMatchObject({ reach: 2, principals: [reader, viewer] });
  });

  it('keeps 50 principals and counts reach on past them', async () => {
    const item = randomUUID();
    for (let i = 0; i < 52; i += 1) await plant({ item, who: randomUUID(), event: 'read' });
    await run();
    const row = await usage(item);
    expect(row?.principals).toHaveLength(50);
    expect(row?.reach).toBe(52);
  });

  it('keeps each principal that marked an item wrong once, across runs, at most 50', async () => {
    const [item, reader, other] = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < 3; i += 1) await plant({ item, who: reader, event: 'feedback_wrong' });
    await run();
    expect(await usage(item)).toMatchObject({ wrong: 3, wrong_principals: [reader] });
    await plant({ item, who: reader, event: 'feedback_wrong' });
    await plant({ item, who: other, event: 'feedback_wrong' });
    await run();
    expect(await usage(item)).toMatchObject({ wrong: 5, wrong_principals: [reader, other] });

    const many = randomUUID();
    for (let i = 0; i < 52; i += 1) {
      await plant({ item: many, who: randomUUID(), event: 'feedback_wrong' });
    }
    await run();
    expect(await usage(many)).toMatchObject({ wrong: 52, reach: 0 });
    expect((await usage(many))?.wrong_principals).toHaveLength(50);
  });

  it('sets last used from a use, never from shown, and never moves it back', async () => {
    const [item, who] = [randomUUID(), randomUUID()];
    await plant({ item, who, event: 'shown' });
    await run();
    expect((await usage(item))?.last_used_at).toBeNull();
    await plant({ item, who, event: 'read', daysAgo: 1 });
    await run();
    const first = new Date((await usage(item))?.last_used_at as Date).getTime();
    expect(Date.now() - first).toBeGreaterThan(23 * 3_600_000);
    await plant({ item, who, event: 'feedback_useful' });
    await run();
    const second = new Date((await usage(item))?.last_used_at as Date).getTime();
    expect(second).toBeGreaterThan(first);
    await plant({ item, who, event: 'cited', daysAgo: 5 });
    await run();
    expect(new Date((await usage(item))?.last_used_at as Date).getTime()).toBe(second);
  });

  it('rolls each workspace into its own rows, round-robin inside the budget', async () => {
    const [mine, theirs, who] = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < 3; i += 1) await plant({ item: mine, who, event: 'read' });
    for (let i = 0; i < 3; i += 1) {
      await plant({ item: theirs, who, event: 'read', workspace: fx.other });
    }
    expect(await run({ passRows: 2, runRows: 4 })).toEqual({ workspaces: 2, events: 4 });
    expect(await unrolled()).toBe(2);
    expect(await run({ passRows: 2, runRows: 100 })).toEqual({ workspaces: 2, events: 2 });
    expect((await usage(mine))?.reads).toBe(3);
    expect((await usage(theirs, fx.other))?.reads).toBe(3);
    expect(await usage(theirs)).toBeUndefined();
  });

  it('reads no old events: a pass works where every look at one is refused', async () => {
    const [item, who] = [randomUUID(), randomUUID()];
    await plantOld(5_000);
    await plant({ item, who, event: 'read' });
    // A policy beside the worker's own that fails the statement as soon as it reads an old event.
    await fx.admin.execute(sql`
      create function refuse_old_event(at timestamptz) returns boolean language plpgsql as $$
      begin
        if at < now() - interval '90 days' then raise exception 'read an old event'; end if;
        return true;
      end $$`);
    await fx.admin.execute(sql`grant execute on function refuse_old_event to onebrain_worker`);
    await fx.admin.execute(sql`
      create policy refuse_old on usage_events as restrictive for all to onebrain_worker
        using (refuse_old_event(at))`);
    await fx.admin.execute(sql`analyze usage_events`);
    try {
      expect(await run()).toEqual({ workspaces: 1, events: 1 });
      // The check itself works: the daily delete does read them.
      const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
      expect(await pruneUsage(fx.deps)).toMatchObject({ failed: 1, events: 0 });
      logged.mockRestore();
    } finally {
      await fx.admin.execute(sql`drop policy refuse_old on usage_events`);
      await fx.admin.execute(sql`drop function refuse_old_event`);
    }
    expect(await left()).toBe(5_001);
  });

  it('folds a full pass of 5,000 events on 5,000 distinct items', async () => {
    // One row per item is 14 parameters: one statement for all of them passes the driver's limit.
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      select ${fx.kenso}, 'memory', gen_random_uuid(), gen_random_uuid(), 'read'
        from generate_series(1, 5000)`);
    expect(await run()).toEqual({ workspaces: 1, events: 5_000 });
    expect(await unrolled()).toBe(0);
    const [rows] = await fx.admin.execute<{ n: number; reads: number; reach: number }>(sql`
      select count(*)::int as n, sum(reads)::int as reads, sum(reach)::int as reach
        from item_usage where workspace_id = ${fx.kenso}`);
    expect({ ...rows }).toEqual({ n: 5_000, reads: 5_000, reach: 5_000 });
  });

  it('answers zeros when no workspace has a new event', async () => {
    expect(await run()).toEqual({ workspaces: 0, events: 0 });
  });
});

describe('pruneUsage', () => {
  it('deletes counted events older than 90 days, and keeps younger and uncounted ones', async () => {
    const [item, who] = [randomUUID(), randomUUID()];
    await plant({ item, who, event: 'read', daysAgo: 91 });
    await run();
    await plant({ item, who, event: 'read', daysAgo: 89, rolled: true });
    await plant({ item, who, event: 'read', daysAgo: 95 }); // nobody counted it yet
    expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 1, failed: 0, events: 1 });
    const rows = await fx.admin.execute<{ days: number }>(sql`
      select floor(extract(epoch from now() - at) / 86400)::int as days
        from usage_events where item_id = ${item} order by at`);
    expect(rows.map((row) => row.days)).toEqual([95, 89]);
    // The count of the deleted event stays, and the one that waited is counted before it goes.
    expect((await usage(item))?.reads).toBe(1);
    await run();
    expect((await usage(item))?.reads).toBe(2);
    expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 1, failed: 0, events: 1 });
    expect(await left()).toBe(1);
  });

  it('cleans workspaces without a new event, in one run, and a second run finds nothing', async () => {
    await plantOld(12_000);
    await plantOld(3, fx.other);
    expect(await run()).toEqual({ workspaces: 0, events: 0 });
    expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 2, failed: 0, events: 12_003 });
    expect([await left(), await left(fx.other)]).toEqual([0, 0]);
    expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 0, failed: 0, events: 0 });
  });

  it.each(['kenso', 'other'] as const)('goes on when the workspace %s fails', async (failing) => {
    const working = failing === 'kenso' ? 'other' : 'kenso';
    await plantOld(2);
    await plantOld(2, fx.other);
    await fx.admin.execute(
      sql.raw(`
      create function refuse_delete() returns trigger language plpgsql as $$
      begin
        if old.workspace_id = '${fx[failing]}' then raise exception 'no'; end if;
        return old;
      end $$;
      create trigger refuse_delete before delete on usage_events
        for each row execute function refuse_delete()`),
    );
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
    try {
      expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 1, failed: 1, events: 2 });
      expect(logged.mock.calls).toEqual([
        [
          'Could not delete old usage events',
          { workspaceId: fx[failing], name: expect.any(String), code: 'P0001' },
        ],
      ]);
    } finally {
      logged.mockRestore();
      await fx.admin.execute(sql`drop trigger refuse_delete on usage_events`);
      await fx.admin.execute(sql`drop function refuse_delete`);
    }
    expect([await left(fx[failing]), await left(fx[working])]).toEqual([2, 0]);
    // The next run takes what was left.
    expect(await pruneUsage(fx.deps)).toEqual({ workspaces: 1, failed: 0, events: 2 });
  });
});
