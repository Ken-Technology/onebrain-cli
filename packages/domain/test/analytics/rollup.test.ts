// Task 71: the activity-rollup job counts audit events into activity_daily (rollupActivity,
// packages/domain/src/analytics/rollup.ts). Events are written with plain SQL as the owner role,
// so each test sets the channel, the time and the detail it is about. The trigger still numbers
// them: every test starts from an empty log, so seq starts at 1 in each workspace.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rollupActivity } from '../../src/analytics/rollup.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
let shared = ''; // notes/plan.md, a workspace file
let mine = ''; // me/diary.md, private to a@test
const AT = new Date('2026-11-10T23:30:00Z'); // 00:30 on the 11th in Berlin: the UTC day counts

beforeAll(async () => {
  fx = await setup();
  await putFile(fx.ctx, fx.asA, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asA, { path: 'me/diary.md', body: 'Dear diary.', baseVersion: 0 });
  shared = await fx.nodeId('notes/plan.md');
  mine = await fx.nodeId('me/diary.md');
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from activity_daily`);
  await fx.admin.execute(sql`delete from activity_cursor`);
  await fx.admin.execute(sql`delete from audit_events`);
});

type Event = {
  action: string;
  resource?: string | null;
  detail?: Record<string, unknown>;
  via?: string | null;
  at?: Date;
  workspace?: string;
  outcome?: 'ok' | 'denied';
};
/** One audit event as recordAudit writes it, with the channel and the time the test needs. */
const event = (e: Event) =>
  fx.admin.execute(sql`
    insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, resource_id,
                              request_id, outcome, detail, via, occurred_at)
    values (${e.workspace ?? fx.kenso}, ${fx.a}, ${e.action}, 'test', ${e.resource ?? null},
            ${randomUUID()}, ${e.outcome ?? 'ok'}, ${JSON.stringify(e.detail ?? {})}::jsonb,
            ${e.via === undefined ? 'rest' : e.via}, ${(e.at ?? AT).toISOString()}::timestamptz)`);
const run = (limits?: { passRows: number; runRows: number }) =>
  rollupActivity({ db: fx.deps.db }, limits);
type Row = { day: string; kind: string; via: string; resource_id: string | null; count: number };
/** activity_daily of a workspace, as the owner reads it. */
const counts = async (workspace = fx.kenso): Promise<Row[]> =>
  (
    await fx.admin.execute<Row>(sql`
      select to_char(day, 'YYYY-MM-DD') as day, kind, via, resource_id, count
        from activity_daily where workspace_id = ${workspace}
       order by day, kind, via, resource_id nulls first`)
  ).map((row) => ({ ...row }));
const total = async (workspace = fx.kenso) =>
  Number(
    (
      await fx.admin.execute<{ n: number }>(
        sql`select coalesce(sum(count), 0)::int as n from activity_daily where workspace_id = ${workspace}`,
      )
    )[0]?.n,
  );
const cursor = async (workspace = fx.kenso) =>
  Number(
    (
      await fx.admin.execute<{ last_seq: string }>(
        sql`select last_seq from activity_cursor where workspace_id = ${workspace}`,
      )
    )[0]?.last_seq ?? 0,
  );
const auditRows = async () =>
  Number(
    (await fx.admin.execute<{ n: number }>(sql`select count(*)::int as n from audit_events`))[0]?.n,
  );

describe('rollupActivity', () => {
  it('counts each kind once, by UTC day, actor, channel and node, and skips what it does not count', async () => {
    await event({ action: 'file.read', resource: shared, detail: { version: 1 } });
    await event({ action: 'file.read', resource: shared, at: new Date('2026-11-10T08:00:00Z') });
    await event({
      action: 'search',
      detail: { resultIds: [shared], count: 1, vector: false },
      via: 'mcp',
    });
    await event({
      action: 'search',
      detail: { resultIds: [], count: 0, vector: false },
      via: 'mcp',
    });
    await event({
      action: 'memory.create',
      resource: randomUUID(),
      detail: { sourceItemId: randomUUID() },
      via: 'cli',
    });
    await event({
      action: 'memory.create',
      resource: randomUUID(),
      detail: { duplicate: true },
      via: 'cli',
    });
    await event({
      action: 'improvement.accept',
      resource: randomUUID(),
      detail: { nodeId: shared, version: 2, edited: false },
    });
    await event({
      action: 'improvement.dismiss',
      resource: randomUUID(),
      detail: { nodeId: shared },
      via: 'worker',
    });
    await event({ action: 'folder.create', resource: shared });
    await event({ action: 'file.read', resource: shared, outcome: 'denied' });

    // Two passes commit: kenso's, and other's, which reads nothing.
    expect(await run()).toEqual({ workspaces: 1, passes: 2, events: 10, failed: 0 });
    expect(await counts()).toEqual([
      { day: '2026-11-10', kind: 'file_read', via: 'rest', resource_id: shared, count: 2 },
      { day: '2026-11-10', kind: 'improvement_accepted', via: 'rest', resource_id: null, count: 1 },
      {
        day: '2026-11-10',
        kind: 'improvement_dismissed',
        via: 'worker',
        resource_id: null,
        count: 1,
      },
      { day: '2026-11-10', kind: 'memory_saved', via: 'cli', resource_id: null, count: 1 },
      { day: '2026-11-10', kind: 'search', via: 'mcp', resource_id: null, count: 2 },
      { day: '2026-11-10', kind: 'search_empty', via: 'mcp', resource_id: null, count: 1 },
    ]);
    const [read] = await fx.admin.execute<{ last_at: string; actor_id: string }>(
      sql`select last_at, actor_id from activity_daily where kind = 'file_read'`,
    );
    // The newest of the two reads; postgres.js answers a timestamptz as text through raw SQL.
    expect({ last_at: new Date(read?.last_at ?? ''), actor_id: read?.actor_id }).toEqual({
      last_at: AT,
      actor_id: fx.a,
    });
    expect(await cursor()).toBe(10);
  });

  it('two runs over the same events count them once', async () => {
    for (let i = 0; i < 3; i += 1) await event({ action: 'file.read', resource: shared });
    await run();
    const first = await counts();
    expect(await run()).toMatchObject({ events: 0, failed: 0 });
    expect(await counts()).toEqual(first);
    expect(await total()).toBe(3);
  });

  it('a read of a private node, or of a node that is gone, is counted with no node', async () => {
    await event({ action: 'file.read', resource: mine });
    await event({ action: 'skill.read', resource: randomUUID() }); // purged: nothing says whose it was
    await event({ action: 'file.read', resource: shared });
    await run();
    expect((await counts()).map((row) => [row.kind, row.resource_id, row.count])).toEqual([
      ['file_read', null, 1],
      ['file_read', shared, 1],
      ['skill_read', null, 1],
    ]);
  });

  it('an event with no channel (every event before Stage 3) or an unknown one counts under unknown, on its own day', async () => {
    const old = new Date('2026-09-30T12:00:00Z');
    await event({ action: 'search', detail: { count: 2 }, via: null, at: old });
    await event({ action: 'search', detail: { count: 2 }, via: 'web', at: old });
    await run();
    expect(await counts()).toEqual([
      { day: '2026-09-30', kind: 'search', via: 'unknown', resource_id: null, count: 2 },
    ]);
  });

  it('counts what the Mac app does (X-OneBrain-Via: desktop) under desktop, a quick capture’s save included (DEV-12853)', async () => {
    await event({ action: 'memory.create', resource: randomUUID(), detail: {}, via: 'desktop' });
    await event({ action: 'search', detail: { count: 2 }, via: 'desktop' });
    await event({ action: 'file.read', resource: shared, via: 'desktop' });
    await run();
    expect((await counts()).map((row) => [row.kind, row.via, row.count])).toEqual([
      ['file_read', 'desktop', 1],
      ['memory_saved', 'desktop', 1],
      ['search', 'desktop', 1],
    ]);
  });

  it("counts 'api', a bearer token on REST that is not the web app's, under rest (Web and API)", async () => {
    await event({ action: 'search', detail: { count: 2 }, via: 'api' });
    await event({ action: 'search', detail: { count: 2 }, via: 'rest' });
    await run();
    expect((await counts()).map((row) => [row.kind, row.via, row.count])).toEqual([
      ['search', 'rest', 2],
    ]);
  });

  it('reads at most passRows a pass and runRows a run, and a busy workspace does not starve another', async () => {
    for (let i = 0; i < 10; i += 1) await event({ action: 'file.read', resource: shared });
    for (let i = 0; i < 2; i += 1) {
      await event({ action: 'search', detail: { count: 1 }, workspace: fx.other });
    }
    expect(await run({ passRows: 3, runRows: 7 })).toMatchObject({ events: 7, failed: 0 });
    expect([await total(fx.kenso), await total(fx.other)]).toEqual([5, 2]);
    expect([await cursor(fx.kenso), await cursor(fx.other)]).toEqual([5, 2]);
    expect(await run({ passRows: 3, runRows: 7 })).toMatchObject({ events: 5 });
    expect(await total(fx.kenso)).toBe(10);
  });

  it('moves the counts and the cursor together: a pass that fails counts nothing, and the next run counts each event once', async () => {
    for (let i = 0; i < 3; i += 1) await event({ action: 'file.read', resource: shared });
    await fx.admin.execute(
      sql.raw(`create or replace function test_refuse() returns trigger
      language plpgsql as $$ begin raise exception 'refused by the test'; end $$`),
    );
    await fx.admin.execute(
      sql`create trigger test_refuse before update on activity_cursor for each row execute function test_refuse()`,
    );
    try {
      expect(await run()).toMatchObject({ events: 0, failed: 1 });
      expect(await counts()).toEqual([]);
    } finally {
      await fx.admin.execute(sql`drop trigger if exists test_refuse on activity_cursor`);
    }
    expect(await run()).toMatchObject({ events: 3, failed: 0 });
    expect(await total()).toBe(3);
  });

  it('two runs at once count each event once', async () => {
    for (let i = 0; i < 20; i += 1) await event({ action: 'file.read', resource: shared });
    await Promise.all([run({ passRows: 4, runRows: 50 }), run({ passRows: 4, runRows: 50 })]);
    expect(await total()).toBe(20);
    expect(await cursor()).toBe(20);
  });

  it('counts what getFile records, with its channel', async () => {
    await getFile(fx.ctx, fx.asA, { path: 'notes/plan.md' });
    await getFile(fx.ctx, { ...fx.asA, via: 'mcp' }, { path: 'notes/plan.md' });
    await run();
    expect(
      (await counts())
        .filter((row) => row.kind === 'file_read')
        .map((row) => [row.via, row.resource_id, row.count]),
    ).toEqual([
      ['mcp', shared, 1],
      ['rest', shared, 1],
    ]);
  });

  it('counts a memory the loop saves (loop.merge new, different or corrects), and not a repeat it only adds a quote to (same)', async () => {
    for (const decision of ['new', 'same', 'different', 'corrects']) {
      await event({
        action: 'loop.merge',
        resource: randomUUID(),
        detail: { decision, sourceId: randomUUID() },
        via: 'worker',
      });
    }
    await run();
    expect(await counts()).toEqual([
      { day: '2026-11-10', kind: 'memory_saved', via: 'worker', resource_id: null, count: 3 },
    ]);
  });

  it('starts each run with the workspace whose cursor moved longest ago, so a full run does not always skip the same one', async () => {
    for (const workspace of [fx.kenso, fx.other]) {
      for (let i = 0; i < 6; i += 1) {
        await event({ action: 'file.read', resource: shared, workspace });
      }
    }
    // A run's budget is one pass: the workspace listed first takes all of it.
    const limits = { passRows: 3, runRows: 3 };
    const [first, second] = [fx.kenso, fx.other].sort();
    await run(limits);
    expect([await total(first), await total(second)]).toEqual([3, 0]);
    await run(limits); // second has no cursor yet: it goes first
    expect([await total(first), await total(second)]).toEqual([3, 3]);
    await run(limits); // first's cursor moved before second's
    expect([await total(first), await total(second)]).toEqual([6, 3]);
  });

  it('records no audit event and counts nothing of another workspace', async () => {
    await event({ action: 'file.read', resource: shared });
    const before = await auditRows();
    await run();
    expect(await auditRows()).toBe(before);
    expect(await counts(fx.other)).toEqual([]);
  });
});

describe('activity_rollup_workspaces', () => {
  it('lists every workspace to the worker, and is a definer function only the worker may call', async () => {
    const listed = await fx.deps.db.execute<{ id: string }>(
      sql`select activity_rollup_workspaces() as id`,
    );
    expect(listed.map((row) => row.id).sort()).toEqual([fx.kenso, fx.other].sort());
    const [fn] = await fx.admin.execute<Record<string, unknown>>(sql`
      select p.prosecdef as definer, p.proconfig as config,
             has_function_privilege('public', p.oid, 'execute') as everyone,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
        from pg_proc p where p.oid = 'activity_rollup_workspaces()'::regprocedure`);
    expect({ ...fn }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      everyone: false,
      app: false,
      worker: true,
      loop: false,
    });
  });
});
