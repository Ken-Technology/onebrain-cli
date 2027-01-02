// Task 44 (S-tier D36): the quality-rollup job turns use events, saves, forgets, reverts and the
// judge's labels into one row per UTC day, metric and group in quality_daily. Every row is planted
// with plain SQL as the owner role, around yesterday 12:00 UTC by the database's clock, so each
// test is inside the job's window whatever the time of day.
import { randomUUID } from 'node:crypto';
import type { Db } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rollupQuality } from '../../src/quality/rollup.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let worker: Db;
let ledger = ''; // a restricted folder only a@test may read
let plan = ''; // clients/acme/plan.md: a file whose review date has passed
const DAY = 24 * 60;

/** Yesterday 12:00 UTC by the database's clock, plus `minutes`. */
const noon = (minutes = 0): SQL =>
  sql`(((date_trunc('day', now() at time zone 'UTC') - interval '12 hours') at time zone 'UTC')
        + make_interval(mins => ${minutes}::int))`;

const run = () => rollupQuality({ db: worker, keys: fx.keys, env: fx.deps.env });

const use = (
  event: string,
  item: { kind: 'memory' | 'file' | 'skill'; id: string },
  opts: { by?: string; request?: string | null; minutes?: number; workspace?: string } = {},
) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, request_id, at)
    values (${opts.workspace ?? fx.kenso}, ${item.kind}, ${item.id}, ${opts.by ?? fx.a}, ${event},
            ${opts.request ?? null}, ${noon(opts.minutes ?? 0)})`);

const memory = async (
  opts: { status?: string; created?: number; validTo?: number; archived?: number } = {},
) => {
  const id = randomUUID();
  await fx.admin.execute(sql`
    insert into memories (id, workspace_id, folder_node_id, text_enc, status, valid_from, valid_to,
                          archived_at, author_principal_id, dedupe_key, created_at)
    values (${id}, ${fx.kenso}, ${fx.folderId}, decode('00', 'hex'), ${opts.status ?? 'accepted'},
            ${noon(opts.created ?? 0)},
            ${opts.validTo === undefined ? null : noon(opts.validTo)},
            ${opts.archived === undefined ? null : noon(opts.archived)},
            ${fx.a}, ${randomUUID()}, ${noon(opts.created ?? 0)})`);
  return id;
};

const improvement = async (opts: {
  origin: string;
  decided?: number;
  reverted?: number;
  applied?: boolean;
}) => {
  await fx.admin.execute(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                              status, proposed_by, decided_at, origin, applied_version, reverted_at)
    values (${fx.kenso}, ${plan}, 1, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'),
            'accepted', ${fx.a}, ${noon(opts.decided ?? 0)}, ${opts.origin},
            ${opts.applied === false ? null : 2},
            ${opts.reverted === undefined ? null : noon(opts.reverted)})`);
};

const sample = (label: string, folder: string | null, writer: string, source: string | null) =>
  fx.admin.execute(sql`
    insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label,
                                 writer_kind, source_kind, endpoint, sampled_at)
    values (${fx.kenso}, 'memory', ${randomUUID()}, ${folder}, ${label}, ${writer}, ${source},
            'fake', ${noon(30)})`);

type Row = {
  metric: string;
  folder: string | null;
  writer: string | null;
  source: string | null;
  n: number;
  d: number;
};
/** quality_daily of yesterday in a workspace, as the owner reads it. */
const rows = async (workspace = fx.kenso): Promise<Row[]> =>
  (
    await fx.admin.execute<Row>(sql`
      select metric, folder_node_id as folder, writer_kind as writer, source_kind as source,
             numerator as n, denominator as d
        from quality_daily
       where workspace_id = ${workspace} and day = (now() at time zone 'UTC')::date - 1
       order by metric, folder_node_id nulls first, writer_kind nulls first, source_kind nulls first`)
  ).map((row) => ({ ...row, n: Number(row.n), d: Number(row.d) }));
const metric = async (name: string) => (await rows()).filter((row) => row.metric === name);

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  worker = fx.database.connect('worker');
  const [folder] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'ledger', 'ledger', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
    returning id`);
  ledger = folder?.id as string;
  const [file] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, ${fx.folderId}, 'file', 'plan.md', 'clients/acme/plan.md',
            (select ancestors || id from nodes where id = ${fx.folderId}), ${fx.adminId}, 'workspace', 'open', 'inherit')
    returning id`);
  plan = file?.id as string;
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, updated_by)
    values (${plan}, ${fx.kenso}, '2020-01-01', ${fx.adminId})`);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  for (const table of [
    'quality_daily',
    'quality_samples',
    'usage_events',
    'improvements',
    'memories',
  ]) {
    await fx.admin.execute(sql`delete from ${sql.identifier(table)}`);
  }
});

describe('rollupQuality', () => {
  it('counts hits, use after recall and stale use from what was shown and then used', async () => {
    const live = await memory();
    const archived = await memory({ status: 'archived', archived: -60 });
    const [r1, r2] = [randomUUID(), randomUUID()];
    // r1, a@test: a live memory and an overdue file shown; a@test reads the memory 10 minutes later.
    await use('shown', { kind: 'memory', id: live }, { request: r1 });
    await use('shown', { kind: 'file', id: plan }, { request: r1 });
    await use('read', { kind: 'memory', id: live }, { minutes: 10 });
    // r2, b@test: an archived memory shown; b@test reads it 90 minutes later, past the window,
    // and a@test reads it at once, but a@test was not the one shown it.
    await use('shown', { kind: 'memory', id: archived }, { request: r2, by: fx.b });
    await use('read', { kind: 'memory', id: archived }, { by: fx.b, minutes: 90 });
    await use('read', { kind: 'memory', id: archived }, { minutes: 1 });

    expect(await run()).toEqual({ days: 1 });
    expect(await metric('hit')).toEqual([
      { metric: 'hit', folder: null, writer: null, source: null, n: 1, d: 2 },
    ]);
    expect((await metric('used_after_recall'))[0]).toMatchObject({ n: 1, d: 3 });
    expect((await metric('stale_use'))[0]).toMatchObject({ n: 2, d: 3 }); // the file and the archived memory
  });

  // Task 194 (F9), as search marks a file overdue: its age counts only where the server sets
  // reverifyDays (DEV-32643).
  it('counts a file shown a set reverifyDays or more after its last review, else its creation, as stale use', async () => {
    const file = async (name: string, reviewedDaysAgo: number | null, createdDaysAgo: number) => {
      const [row] = await fx.admin.execute<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           visibility, access, write_policy, created_at)
        values (${fx.kenso}, ${fx.folderId}, 'file', ${name}, ${`clients/acme/${name}`},
                (select ancestors || id from nodes where id = ${fx.folderId}), ${fx.adminId},
                'workspace', 'open', 'inherit', ${noon(-createdDaysAgo * DAY)})
        returning id`);
      const id = row?.id as string;
      if (reviewedDaysAgo !== null) {
        await fx.admin.execute(sql`
          insert into node_meta (node_id, workspace_id, reviewed_at, updated_by)
          values (${id}, ${fx.kenso}, ${noon(-reviewedDaysAgo * DAY)}, ${fx.adminId})`);
      }
      return id;
    };
    const reviewedLongAgo = await file('reviewed-long-ago.md', 100, 200);
    const createdLongAgo = await file('created-long-ago.md', null, 100);
    const reviewedLately = await file('reviewed-lately.md', 10, 200);
    const request = randomUUID();
    for (const id of [reviewedLongAgo, createdLongAgo, reviewedLately]) {
      await use('shown', { kind: 'file', id }, { request });
    }
    await run();
    expect((await metric('stale_use'))[0]).toMatchObject({ n: 0, d: 3 });
    for (const [reverifyDays, n] of [
      [90, 2],
      [150, 0],
    ] as const) {
      await rollupQuality({
        db: worker,
        keys: fx.keys,
        env: { ...fx.deps.env, LOOP_THRESHOLDS: { reverifyDays } },
      });
      expect((await metric('stale_use'))[0]).toMatchObject({ n, d: 3 });
    }
  });

  it('pins the counts over items shown many times, with uses in, before and past each window', async () => {
    // Task 98: the window's end is computed once per shown row. Every number here must stay put.
    const [m1, m2, m3] = [await memory(), await memory(), await memory()];
    const file = { kind: 'file' as const, id: plan }; // past its review date: stale when shown
    const [r1, r2, r3, r4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const shown = async (request: string, by: string, minutes: number, ids: string[]) => {
      for (const id of ids) {
        await use('shown', id === plan ? file : { kind: 'memory', id }, { request, by, minutes });
      }
    };
    await shown(r1, fx.a, 0, [m1, m2, plan]);
    await shown(r2, fx.a, 30, [m1, m3]);
    await shown(r3, fx.b, 120, [m1, m2]);
    await shown(r4, fx.b, 200, [plan, m3]);
    await use('read', { kind: 'memory', id: m1 }, { minutes: 10 }); // r1's m1
    await use('read', { kind: 'memory', id: m1 }, { minutes: 89 }); // r2's m1, a minute before its end
    await use('read', { kind: 'memory', id: m1 }, { by: fx.b, minutes: 180 }); // r3's m1 ends at 180
    await use('read', { kind: 'memory', id: m3 }, { minutes: 20 }); // before r2 showed m3
    await use('feedback_useful', { kind: 'memory', id: m2 }, { minutes: 59 }); // r1's m2: used
    await use('read', { kind: 'memory', id: m2 }, { minutes: 150 }); // a@test was not shown r3
    await use('acted_ok', { kind: 'memory', id: m2 }, { by: fx.b, minutes: 179 }); // r3's m2: used
    await use('read', file, { minutes: 61 }); // past r1's window
    await use('read', file, { by: fx.b, minutes: 210 }); // r4's file
    await use('read', { kind: 'memory', id: m3 }, { by: fx.b, minutes: 230 }); // r4's m3
    await use('cited', { kind: 'memory', id: m3 }, { by: fx.adminId, minutes: 240 }); // r4's m3

    expect(await run()).toEqual({ days: 1 });
    expect(await metric('hit')).toEqual([
      { metric: 'hit', folder: null, writer: null, source: null, n: 3, d: 4 }, // all but r3
    ]);
    expect((await metric('used_after_recall'))[0]).toMatchObject({ n: 6, d: 9 });
    expect((await metric('stale_use'))[0]).toMatchObject({ n: 2, d: 9 }); // the file, twice
  });

  it('counts a citation by anyone, and an action or a useful verdict by the one shown it, as use', async () => {
    const [m1, m2, m3] = [await memory(), await memory(), await memory()];
    const request = randomUUID();
    for (const id of [m1, m2, m3]) await use('shown', { kind: 'memory', id }, { request });
    await use('cited', { kind: 'memory', id: m1 }, { by: fx.adminId, minutes: 30 });
    await use('acted_ok', { kind: 'memory', id: m2 }, { minutes: 5 });
    await use('feedback_useful', { kind: 'memory', id: m3 }, { by: fx.b, minutes: 5 });

    await run();
    expect((await metric('hit'))[0]).toMatchObject({ n: 1, d: 1 }); // cited
    expect((await metric('used_after_recall'))[0]).toMatchObject({ n: 2, d: 3 }); // not b@test's verdict
    expect((await metric('stale_use'))[0]).toMatchObject({ n: 0, d: 3 });
  });

  it('counts a skill shown and then read or rated as a file as used', async () => {
    // Search records a skill file as 'skill'; reading it and its feedback record it as 'file'.
    const [r1, r2] = [randomUUID(), randomUUID()];
    await use('shown', { kind: 'skill', id: plan }, { request: r1 });
    await use('read', { kind: 'file', id: plan }, { minutes: 5 });
    await use('shown', { kind: 'skill', id: plan }, { request: r2, by: fx.b, minutes: 120 });
    await use('feedback_useful', { kind: 'file', id: plan }, { by: fx.b, minutes: 125 });

    await run();
    expect((await metric('hit'))[0]).toMatchObject({ n: 1, d: 2 }); // the read; a verdict is no hit
    expect((await metric('used_after_recall'))[0]).toMatchObject({ n: 2, d: 2 });
  });

  it('counts forgets and rejections per save and reverts per applied change', async () => {
    await memory();
    await memory();
    await memory({ status: 'retired', validTo: 60 }); // saved and forgotten the same day
    await memory({ status: 'retired', created: -3 * DAY, validTo: 0 }); // saved earlier, forgotten yesterday
    await memory({ status: 'rejected', validTo: 30 }); // saved and rejected in review the same day
    await improvement({ origin: 'draft' });
    await improvement({ origin: 'draft', reverted: 120 });
    await improvement({ origin: 'revert' }); // the undo itself is not an applied change
    await improvement({ origin: 'draft', applied: false }); // dropped, never applied

    await run();
    expect((await metric('correction'))[0]).toMatchObject({ n: 3, d: 4 });
    expect((await metric('revert'))[0]).toMatchObject({ n: 1, d: 2 });
  });

  it('turns the judge labels into accuracy per folder and junk per writer and source', async () => {
    await sample('right', fx.folderId, 'agent', 'agent_save');
    await sample('wrong', ledger, 'loop', 'session');
    await sample('right', null, 'user', 'agent_save');
    await sample('duplicate', null, 'user', 'agent_save');

    await run();
    const byFolder = new Map((await metric('accuracy')).map((row) => [row.folder, [row.n, row.d]]));
    expect(byFolder).toEqual(
      new Map([
        [null, [1, 2]],
        [fx.folderId, [1, 1]],
        [ledger, [0, 1]],
      ]),
    );
    expect(
      (await metric('junk')).map((row) => [row.writer, row.source, row.n, row.d, row.folder]),
    ).toEqual(
      expect.arrayContaining([
        ['agent', 'agent_save', 0, 1, null],
        ['loop', 'session', 1, 1, null],
        ['user', 'agent_save', 1, 2, null],
      ]),
    );
  });

  it('recomputes the last days on every run, counts nothing twice and writes no empty row', async () => {
    const shown = await memory();
    const request = randomUUID();
    await use('shown', { kind: 'memory', id: shown }, { request });
    await run();
    expect((await metric('hit'))[0]).toMatchObject({ n: 0, d: 1 });
    await use('read', { kind: 'memory', id: shown }, { minutes: 20 }); // a read that arrived late
    await run();
    expect(await metric('hit')).toEqual([
      { metric: 'hit', folder: null, writer: null, source: null, n: 1, d: 1 },
    ]);
    expect(await metric('revert')).toEqual([]); // nothing applied, nothing reverted
  });

  it('leaves out today and days before its window, and keeps each workspace to itself', async () => {
    const id = await memory({ created: -4 * DAY }); // saved before the window: no correction row
    await use('shown', { kind: 'memory', id }, { request: randomUUID(), minutes: DAY }); // today
    await use('shown', { kind: 'memory', id }, { request: randomUUID(), minutes: -4 * DAY });
    await use('shown', { kind: 'memory', id }, { request: randomUUID(), workspace: fx.other });

    expect(await run()).toEqual({ days: 1 }); // the other workspace's yesterday
    const all = await fx.admin.execute<{ workspace_id: string; n: number }>(
      sql`select workspace_id, count(*)::int as n from quality_daily group by workspace_id`,
    );
    expect(all.map((row) => row.workspace_id)).toEqual([fx.other]);
    expect(await rows()).toEqual([]);
  });
});
