// Task 72a: the analytics reads of content (packages/domain/src/analytics/{overview,files,review}.ts)
// read activity_daily and node_meta under row-level security. Counts are inserted as the owner
// role, the way the activity rollup writes them, so nothing here waits for the rollup. One test
// per row of the privacy rule: totals for every member; a file only for those who read it; names
// for workspace admins only; a private file never named.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getFileActivity, listFileActivity } from '../../src/analytics/files.ts';
import { getAnalyticsOverview } from '../../src/analytics/overview.ts';
import { getReviewStats } from '../../src/analytics/review.ts';
import { ROLLUP_PASS_ROWS } from '../../src/analytics/rollup.ts';
import { putFile } from '../../src/files/put.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

const DAY = 86_400_000;
let fx: LoopFixture;
let shared = ''; // notes/plan.md: every member reads it
let other = ''; // notes/other.md
let hidden = ''; // clients/acme/plan.md: clients/acme is restricted with no grant, so only admin@test reads it
let mine = ''; // me/diary.md, private to a@test
let viewer: Caller; // v@test, a viewer
let asAgent: Caller; // an agent owned by admin@test: an admin's role, never shown names

const nodeId = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    )
  ).id;
/** The UTC date `n` days before today (after it when negative), as the database counts days. */
const dayAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  await putFile(fx.ctx, fx.asAdmin, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asAdmin, { path: 'notes/other.md', body: 'Other.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asAdmin, {
    path: 'clients/acme/plan.md',
    body: 'Acme.',
    baseVersion: 0,
  });
  await putFile(fx.ctx, fx.asA, { path: 'me/diary.md', body: 'Dear diary.', baseVersion: 0 });
  await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${fx.folderId}`);
  shared = await nodeId('notes/plan.md');
  other = await nodeId('notes/other.md');
  hidden = await nodeId('clients/acme/plan.md');
  mine = await nodeId('me/diary.md');
  const { id: v } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`);
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${v}, 'viewer')`,
  );
  viewer = {
    ...fx.asB,
    principalId: v,
    actsAs: v,
    displayName: 'v@test',
    email: 'v@test',
    role: 'viewer',
  };
  const { id: agent } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${fx.kenso}, 'user', ${fx.adminId}) returning id`);
  asAgent = {
    ...fx.asAdmin,
    principalId: agent,
    kind: 'agent',
    displayName: 'admin-claude',
    email: null,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
  };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  for (const table of ['activity_daily', 'activity_cursor', 'node_meta', 'improvements']) {
    await fx.admin.execute(sql.raw(`delete from ${table}`));
  }
});

/** One row of activity_daily as the rollup writes it. `ago` is days before today, UTC. */
const add = (r: {
  kind: string;
  actor: string;
  resource?: string | null;
  via?: string;
  ago?: number;
  count?: number;
  workspace?: string;
}) =>
  fx.admin.execute(sql`
    insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
    values (${r.workspace ?? fx.kenso}, ${dayAgo(r.ago ?? 0)}::date, ${r.kind}, ${r.actor},
            ${r.via ?? 'rest'}, ${r.resource ?? null}, ${r.count ?? 1},
            ${new Date(Date.now() - (r.ago ?? 0) * DAY).toISOString()}::timestamptz)`);
/** An improvement on a node, written as the owner, as overview.test.ts writes one. */
const improvement = (node: string, status: string, decided: Date | null = null) =>
  fx.admin.execute(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                              status, proposed_by, decided_at)
    values (${fx.kenso}, ${node}, 1, '\\x00', '\\x00', '\\x00', ${status}, ${fx.adminId},
            ${decided ? decided.toISOString() : null}::timestamptz)`);
const meta = (node: string, m: { reviewBy?: string; reviewedAt?: Date }) =>
  fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, reviewed_at, updated_by)
    values (${node}, ${fx.kenso}, ${m.reviewBy ?? null}::date,
            ${m.reviewedAt ? m.reviewedAt.toISOString() : null}::timestamptz, ${fx.adminId})`);
const lastEvent = async () =>
  fx.one<{ action: string; resource_id: string | null; detail: Record<string, unknown> }>(sql`
    select action, resource_id, detail from audit_events where workspace_id = ${fx.kenso}
    order by seq desc limit 1`);
/** A refusal as a caller sees it, with the path it typed replaced: hidden must equal missing. */
const refusal = async (call: Promise<unknown>, typed: string) => {
  const error = (await call.then(
    () => null,
    (e: unknown) => e,
  )) as { code: string; message: string; extra: unknown } | null;
  return JSON.parse(
    JSON.stringify({ code: error?.code, message: error?.message, extra: error?.extra }).replaceAll(
      typed,
      '<typed>',
    ),
  );
};
const paths = (reply: { data: { node: { path: string }; reads: number; readers: number }[] }) =>
  reply.data.map((row) => [row.node.path, row.reads, row.readers]);

describe('getAnalyticsOverview', () => {
  it('shows every member the same workspace totals, by day and by channel, reads of files they cannot open included', async () => {
    await add({ kind: 'file_read', actor: fx.adminId, resource: hidden, count: 2 });
    await add({ kind: 'file_read', actor: fx.a, resource: shared, via: 'mcp' });
    await add({ kind: 'file_read', actor: fx.a, resource: null, via: 'mcp', ago: 3 }); // a private read
    await add({ kind: 'search', actor: fx.a, via: 'cli', count: 3, ago: 1 });
    await add({ kind: 'search_empty', actor: fx.a, via: 'cli', ago: 1 });
    await add({ kind: 'skill_read', actor: fx.b, via: 'worker' });
    await add({ kind: 'memory_saved', actor: fx.a });
    await add({ kind: 'improvement_accepted', actor: fx.adminId });
    await add({ kind: 'improvement_dismissed', actor: fx.b });
    await add({ kind: 'search', actor: asAgent.principalId, via: 'mcp' }); // an agent: not a person
    await add({ kind: 'file_read', actor: fx.b, resource: shared, ago: 30, count: 5 }); // the 31st day back
    await add({ kind: 'search', actor: fx.a, workspace: fx.other, count: 9 }); // another workspace

    const reply = await getAnalyticsOverview(fx.ctx, fx.asB, {});
    expect(reply.totals).toEqual({
      searches: 4,
      emptySearches: 1,
      fileReads: 4,
      skillReads: 1,
      memoriesSaved: 1,
      accepted: 1,
      dismissed: 1,
      activePeople: 3,
    });
    expect([reply.from, reply.to]).toEqual([dayAgo(29), dayAgo(0)]);
    expect(reply.byDay).toHaveLength(30);
    expect(reply.byDay.at(-1)).toEqual({
      day: dayAgo(0),
      searches: 1,
      fileReads: 3,
      skillReads: 1,
      memoriesSaved: 1,
    });
    expect(reply.byDay.at(-2)).toEqual({
      day: dayAgo(1),
      searches: 3,
      fileReads: 0,
      skillReads: 0,
      memoriesSaved: 0,
    });
    expect(reply.byDay.at(-4)).toEqual({
      day: dayAgo(3),
      searches: 0,
      fileReads: 1,
      skillReads: 0,
      memoriesSaved: 0,
    });
    expect(reply.byChannel).toEqual([
      { via: 'rest', searches: 0, fileReads: 2, skillReads: 0 },
      { via: 'mcp', searches: 1, fileReads: 2, skillReads: 0 },
      { via: 'cli', searches: 3, fileReads: 0, skillReads: 0 },
      { via: 'desktop', searches: 0, fileReads: 0, skillReads: 0 },
      { via: 'unknown', searches: 0, fileReads: 0, skillReads: 1 }, // the worker's row is shown here
    ]);
    for (const caller of [fx.asAdmin, fx.asA, viewer, asAgent]) {
      expect(await getAnalyticsOverview(fx.ctx, caller, {})).toEqual(reply);
    }
  });

  it('shows the Mac app’s searches and reads under desktop, not unknown (DEV-12853)', async () => {
    await add({ kind: 'search', actor: fx.a, via: 'desktop', count: 2 });
    await add({ kind: 'file_read', actor: fx.a, resource: shared, via: 'desktop' });
    await add({ kind: 'skill_read', actor: fx.a, via: 'desktop', ago: 1 });
    const reply = await getAnalyticsOverview(fx.ctx, fx.asA, {});
    expect(reply.byChannel.filter((c) => c.via === 'desktop' || c.via === 'unknown')).toEqual([
      { via: 'desktop', searches: 2, fileReads: 1, skillReads: 1 },
      { via: 'unknown', searches: 0, fileReads: 0, skillReads: 0 },
    ]);
  });

  it('takes 7, 30 or 90 days, 30 when absent, and refuses anything else', async () => {
    const week = await getAnalyticsOverview(fx.ctx, fx.asA, { days: 7 });
    expect([week.byDay.length, week.from]).toEqual([7, dayAgo(6)]);
    expect((await getAnalyticsOverview(fx.ctx, fx.asA, { days: 90 })).byDay).toHaveLength(90);
    for (const days of [5, 0, 31]) {
      // The input is typed 7 | 30 | 90; another caller can still send any number, so cast it.
      await expect(
        getAnalyticsOverview(fx.ctx, fx.asA, { days: days as never }),
      ).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it('counts proposals and decisions among the improvements the caller may read', async () => {
    await improvement(shared, 'pending');
    await improvement(shared, 'accepted', new Date(Date.now() - DAY));
    await improvement(shared, 'dismissed', new Date());
    await improvement(hidden, 'pending');
    expect((await getAnalyticsOverview(fx.ctx, fx.asB, {})).loop).toEqual({
      proposed: 3,
      accepted: 1,
      dismissed: 1,
    });
    expect((await getAnalyticsOverview(fx.ctx, fx.asAdmin, {})).loop).toEqual({
      proposed: 4,
      accepted: 1,
      dismissed: 1,
    });
  });

  it('says complete only once the rollup has walked to within one pass of the newest event', async () => {
    // The fixture's writes left audit events in kenso, and beforeEach removed the cursor.
    expect((await getAnalyticsOverview(fx.ctx, fx.asA, {})).complete).toBe(false);
    await fx.admin.execute(sql`
      insert into activity_cursor (workspace_id, last_seq, updated_at)
      select ${fx.kenso}, max(seq), now() from audit_events where workspace_id = ${fx.kenso}`);
    expect((await getAnalyticsOverview(fx.ctx, fx.asA, {})).complete).toBe(true);
    await fx.admin.execute(sql`
      insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id)
      select ${fx.kenso}, ${fx.a}, 'test.event', 'test', 'test' from generate_series(1, 5000)`);
    expect((await getAnalyticsOverview(fx.ctx, fx.asA, {})).complete).toBe(false);
  });

  it('refuses a key limited to a folder, as loop activity does: the totals are of the whole workspace', async () => {
    const limited = { ...asAgent, pathPrefix: 'notes' };
    await expect(getAnalyticsOverview(fx.ctx, limited, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    await expect(listFileActivity(fx.ctx, limited, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    await expect(getReviewStats(fx.ctx, limited, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    await add({ kind: 'file_read', actor: fx.a, resource: shared });
    expect(paths(await listFileActivity(fx.ctx, limited, { folder: 'notes' }))).toEqual([
      ['notes/plan.md', 1, 1],
    ]);
  });

  it('records one analytics.overview.read event, last', async () => {
    await getAnalyticsOverview(fx.ctx, fx.asA, { days: 7 });
    expect(await lastEvent()).toEqual({
      action: 'analytics.overview.read',
      resource_id: fx.kenso,
      detail: { days: 7 },
    });
  });
});

describe('listFileActivity', () => {
  it('lists the files the caller can read, most read first, and nothing else', async () => {
    await add({ kind: 'file_read', actor: fx.adminId, resource: hidden, count: 5 });
    await add({ kind: 'file_read', actor: fx.a, resource: shared, count: 2 });
    await add({ kind: 'file_read', actor: fx.b, resource: shared, ago: 2 });
    await add({ kind: 'file_read', actor: fx.a, resource: other });
    await add({ kind: 'file_read', actor: fx.a, resource: null, count: 7 }); // private reads: never a row
    await add({ kind: 'skill_read', actor: fx.a, resource: shared, count: 9 }); // not a file read
    expect(paths(await listFileActivity(fx.ctx, fx.asAdmin, {}))).toEqual([
      ['clients/acme/plan.md', 5, 1],
      ['notes/plan.md', 3, 2],
      ['notes/other.md', 1, 1],
    ]);
    const forB = await listFileActivity(fx.ctx, fx.asB, {});
    expect(paths(forB)).toEqual([
      ['notes/plan.md', 3, 2],
      ['notes/other.md', 1, 1],
    ]);
    expect(forB.data[0]).toEqual({
      node: { id: shared, path: 'notes/plan.md', name: 'plan.md' },
      reads: 3,
      readers: 2,
      lastReadAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(await lastEvent()).toEqual({
      action: 'analytics.files.read',
      resource_id: fx.kenso,
      detail: { days: 30, count: 2 },
    });
  });

  it('never names a private file, not even to its owner, and drops a deleted file', async () => {
    // The rollup stores a private read with no node; were a row ever to carry one, the list still drops it.
    await add({ kind: 'file_read', actor: fx.a, resource: mine, count: 4 });
    await putFile(fx.ctx, fx.asAdmin, { path: 'notes/gone.md', body: 'Gone.', baseVersion: 0 });
    const gone = await nodeId('notes/gone.md');
    await add({ kind: 'file_read', actor: fx.a, resource: gone, count: 6 });
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${gone}`);
    expect(paths(await listFileActivity(fx.ctx, fx.asA, {}))).toEqual([]);
  });

  it('narrows to a folder; a folder the caller cannot read, or a file, answers what a missing folder answers', async () => {
    await add({ kind: 'file_read', actor: fx.adminId, resource: hidden, count: 5 });
    await add({ kind: 'file_read', actor: fx.a, resource: shared, count: 2 });
    expect(paths(await listFileActivity(fx.ctx, fx.asAdmin, { folder: 'clients/acme' }))).toEqual([
      ['clients/acme/plan.md', 5, 1],
    ]);
    const seen = await refusal(
      listFileActivity(fx.ctx, fx.asB, { folder: 'clients/acme' }),
      'clients/acme',
    );
    expect(seen).toEqual(
      await refusal(
        listFileActivity(fx.ctx, fx.asB, { folder: 'clients/nothing' }),
        'clients/nothing',
      ),
    );
    expect(seen.code).toBe('not_found');
    await expect(
      listFileActivity(fx.ctx, fx.asA, { folder: 'notes/plan.md' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('takes a limit from 1 to 100', async () => {
    await add({ kind: 'file_read', actor: fx.a, resource: shared, count: 2 });
    await add({ kind: 'file_read', actor: fx.a, resource: other });
    expect(paths(await listFileActivity(fx.ctx, fx.asA, { limit: 1 }))).toEqual([
      ['notes/plan.md', 2, 1],
    ]);
    for (const limit of [0, 101]) {
      await expect(listFileActivity(fx.ctx, fx.asA, { limit })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });
});

describe('getFileActivity', () => {
  it('answers a reader the reads of a file, a day each, and names who read it to a workspace admin only', async () => {
    await add({ kind: 'file_read', actor: fx.a, resource: shared, count: 2 });
    await add({ kind: 'file_read', actor: fx.b, resource: shared, ago: 2 });
    await add({ kind: 'file_read', actor: fx.a, resource: shared, ago: 8 }); // outside 7 days
    const week = await getFileActivity(fx.ctx, fx.asA, { path: 'notes/plan.md', days: 7 });
    expect(week).toMatchObject({
      reads: 3,
      readers: 2,
      people: null,
      lastReadAt: expect.any(String),
    });
    expect(week.byDay).toHaveLength(7);
    expect(week.byDay.at(-1)).toEqual({ day: dayAgo(0), reads: 2 });
    expect(week.byDay.at(-3)).toEqual({ day: dayAgo(2), reads: 1 });
    expect(week.byDay.filter((day) => day.reads === 0)).toHaveLength(5);
    for (const caller of [fx.asB, viewer, asAgent]) {
      expect((await getFileActivity(fx.ctx, caller, { path: 'notes/plan.md' })).people).toBeNull();
    }
    expect((await getFileActivity(fx.ctx, fx.asAdmin, { path: 'notes/plan.md' })).people).toEqual([
      { person: { id: fx.a, displayName: 'a@test' }, reads: 3, lastReadAt: expect.any(String) },
      { person: { id: fx.b, displayName: 'b@test' }, reads: 1, lastReadAt: expect.any(String) },
    ]);
    expect(await lastEvent()).toEqual({
      action: 'analytics.file.read',
      resource_id: shared,
      detail: { days: 30 },
    });
  });

  it('answers a file the caller cannot read as a missing one, and a folder or a path with no file as missing too', async () => {
    await add({ kind: 'file_read', actor: fx.adminId, resource: hidden, count: 5 });
    const seen = await refusal(
      getFileActivity(fx.ctx, fx.asB, { path: 'clients/acme/plan.md' }),
      'clients/acme/plan.md',
    );
    expect(seen).toEqual(
      await refusal(
        getFileActivity(fx.ctx, fx.asB, { path: 'clients/acme/none.md' }),
        'clients/acme/none.md',
      ),
    );
    expect(seen.code).toBe('not_found');
    await expect(getFileActivity(fx.ctx, fx.asA, { path: 'notes' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(getFileActivity(fx.ctx, fx.asA, { path: 'notes/none.md' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('shows no reads of a private file, even to its owner', async () => {
    await add({ kind: 'file_read', actor: fx.a, resource: mine, count: 4 }); // a row the rollup never writes
    expect(await getFileActivity(fx.ctx, fx.asA, { path: 'me/diary.md', days: 7 })).toEqual({
      reads: 0,
      readers: 0,
      lastReadAt: null,
      byDay: Array.from({ length: 7 }, (_, i) => ({ day: dayAgo(6 - i), reads: 0 })),
      people: null,
    });
  });
});

describe('getReviewStats', () => {
  it('counts the shared files the caller can read by review state', async () => {
    await meta(shared, { reviewBy: dayAgo(1) }); // past due
    await meta(other, { reviewBy: dayAgo(-7), reviewedAt: new Date(Date.now() - 2 * DAY) }); // due soon, reviewed lately
    await meta(hidden, { reviewBy: dayAgo(3) }); // past due, read by the admin only
    expect(await getReviewStats(fx.ctx, fx.asB, {})).toEqual({
      files: 2,
      pastDue: 1,
      dueSoon: 1,
      noDate: 0,
      reviewed30: 1,
    });
    expect(await getReviewStats(fx.ctx, fx.asAdmin, {})).toEqual({
      files: 3,
      pastDue: 2,
      dueSoon: 1,
      noDate: 0,
      reviewed30: 1,
    });
    expect(await lastEvent()).toEqual({
      action: 'analytics.review.read',
      resource_id: fx.kenso,
      detail: { files: 3 },
    });
  });

  it('narrows to a folder, and answers a folder the caller cannot read as a missing one', async () => {
    await meta(hidden, { reviewBy: dayAgo(3) });
    expect(await getReviewStats(fx.ctx, fx.asAdmin, { folder: 'notes' })).toEqual({
      files: 2,
      pastDue: 0,
      dueSoon: 0,
      noDate: 2,
      reviewed30: 0,
    });
    expect(await getReviewStats(fx.ctx, fx.asAdmin, { folder: 'clients/acme' })).toMatchObject({
      files: 1,
      pastDue: 1,
    });
    await expect(getReviewStats(fx.ctx, fx.asB, { folder: 'clients/acme' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('activity_rollup_complete', () => {
  it('counts complete within one rollup pass: its limit is ROLLUP_PASS_ROWS', async () => {
    const [fn] = await fx.admin.execute<{ body: string }>(
      sql`select pg_get_functiondef('activity_rollup_complete()'::regprocedure) as body`,
    );
    const limit = /\(select last_seq from cur\)\s*<\s*(\d+)/.exec(fn?.body ?? '')?.[1];
    expect(Number(limit)).toBe(ROLLUP_PASS_ROWS);
  });

  it('is a definer function only the app role may call', async () => {
    const [fn] = await fx.admin.execute<Record<string, unknown>>(sql`
      select p.prosecdef as definer, p.proconfig as config,
             has_function_privilege('public', p.oid, 'execute') as everyone,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p where p.oid = 'activity_rollup_complete()'::regprocedure`);
    expect({ ...fn }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      everyone: false,
      app: true,
      worker: false,
    });
  });
});
