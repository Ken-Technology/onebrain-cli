// packages/db/sql/318-stier-digest-week-uses.sql: digest_week_uses reads a week's use events through
// usage_events_uses_at_idx, not the workspace's 90 days of events, and only the API role may call
// it. 90 days of events, most of them shown, are analyzed, and sequential scans are off, so the
// planner weighs the index against usage_events_item_idx.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const INDEX = 'usage_events_uses_at_idx';
let database: TestDatabase;
let admin: Sql;
let a: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  const db = database.connect('admin');
  admin = db.$client;
  a = await seed(db, 'a');
  await admin`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
    select ${a.workspaceId}, 'memory', gen_random_uuid(), ${a.principalId},
           case when i % 10 = 0 then 'read' else 'shown' end,
           now() - make_interval(mins => i * 26)
      from generate_series(1, 5000) i`;
  await admin`analyze usage_events`;
}, 120_000);
afterAll(() => database?.drop());

it("reads the week's uses through the index", async () => {
  // The function's own body, its two arguments made literals: explain of a call to a definer
  // function does not show the plan inside it.
  const [fn] = await admin<{ prosrc: string }[]>`
    select prosrc from pg_proc where proname = 'digest_week_uses'`;
  const body = (fn?.prosrc ?? '')
    .replaceAll('p_from', `(now() - interval '14 days')`)
    .replaceAll('p_to', `(now() - interval '7 days')`);
  expect(body).toContain('usage_events');
  const plan = await admin.begin(async (tx) => {
    await tx`select set_config('app.workspace_id', ${a.workspaceId}, true),
                    set_config('app.principal_id', ${a.principalId}, true),
                    set_config('app.acts_as', ${a.principalId}, true)`;
    await tx`set local enable_seqscan = off`;
    return JSON.stringify(await tx.unsafe(`explain (format json) ${body}`));
  });
  expect(plan).toContain(INDEX);
});

it('is a definer function only the API role may call', async () => {
  const [fn] = await admin`
    select p.prosecdef, p.proconfig,
           has_function_privilege('public', p.oid, 'execute') as open,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proname = 'digest_week_uses'`;
  expect({ ...fn }).toEqual({
    prosecdef: true,
    proconfig: ['search_path=public, pg_temp'],
    open: false,
    app: true,
    worker: false,
  });
});
