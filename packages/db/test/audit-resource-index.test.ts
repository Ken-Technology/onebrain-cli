// packages/db/sql/290-stier-audit-resource-index.sql: settled_before and restore's read of the last
// memory.forget look audit events up through audit_events_settle_forget_idx, not by reading the
// workspace's whole log. The log holds a few thousand analyzed events, most of other actions, and
// sequential scans are off, so the planner weighs the index against walking audit_events_seq_unique.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const INDEX = 'audit_events_settle_forget_idx';
let database: TestDatabase;
let admin: Sql;
let app: Sql;
let a: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  const db = database.connect('admin');
  admin = db.$client;
  app = database.connect('app').$client;
  a = await seed(db, 'a');
  await admin`
    insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, resource_id,
                              request_id)
    select ${a.workspaceId}, ${a.principalId},
           case when i % 100 = 0 then 'memory.forget' when i % 100 = 1 then 'memory.settle'
                else 'file.read' end,
           'memory', gen_random_uuid(), 'test'
      from generate_series(1, 5000) i`;
  await admin`analyze audit_events`;
}, 120_000);
afterAll(() => database?.drop());

/** The plan of `statement` as `as`, in a transaction scoped to a's workspace, as JSON text. */
const plan = (as: Sql, statement: string) =>
  as.begin(async (tx) => {
    await tx`select set_config('app.workspace_id', ${a.workspaceId}, true),
                    set_config('app.principal_id', ${a.principalId}, true),
                    set_config('app.acts_as', ${a.principalId}, true)`;
    await tx`set local enable_seqscan = off`;
    return JSON.stringify(await tx.unsafe(`explain (format json) ${statement}`));
  });

it("reads the index for settled_before's lookup", async () => {
  // The function's own body, its two arguments made literals: explain of a call to a definer
  // function does not show the plan inside it.
  const [fn] = await admin<{ prosrc: string }[]>`
    select prosrc from pg_proc where proname = 'settled_before'`;
  const body = (fn?.prosrc ?? '')
    .replaceAll('p_a', `'${randomUUID()}'::uuid`)
    .replaceAll('p_b', `'${randomUUID()}'::uuid`);
  expect(body).toContain('audit_events');
  expect(await plan(admin, body)).toContain(INDEX);
});

it("reads the index for restore's last memory.forget, as the API role", async () => {
  // packages/domain/src/memories/restore.ts, word for word but for its select list.
  const statement = `
    select e.actor_principal_id from audit_events e
     where e.workspace_id = '${a.workspaceId}' and e.action = 'memory.forget'
       and e.resource_id = '${randomUUID()}'
     order by e.seq desc limit 1`;
  // 323's audit_events_restore_walk_idx holds memory.forget events too, and the planner takes
  // whichever of the two is smaller: either reads only this memory's events.
  expect(await plan(app, statement)).toMatch(new RegExp(`${INDEX}|audit_events_restore_walk_idx`));
});
