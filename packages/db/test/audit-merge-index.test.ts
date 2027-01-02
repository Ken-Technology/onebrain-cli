// packages/db/sql/323-stier-audit-merge-index.sql (task 214): an agent's restore of a retired
// memory looks memory.merge events up by the memory merged away, and the last memory.forget or
// memory.restore by the memory each step reached, through audit_events_restore_walk_idx, not by
// reading the workspace's whole log. The log holds a few thousand analyzed events, most of other
// actions, and sequential scans are off, so the planner weighs the index against walking
// audit_events_seq_unique.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const INDEX = 'audit_events_restore_walk_idx';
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
                              request_id, detail)
    select ${a.workspaceId}, ${a.principalId},
           case when i % 100 = 0 then 'memory.merge' when i % 100 = 1 then 'memory.forget'
                when i % 100 = 2 then 'memory.restore' else 'file.read' end,
           'memory', gen_random_uuid(), 'test',
           case when i % 100 = 0 then jsonb_build_object('into', gen_random_uuid()::text)
                else '{}'::jsonb end
      from generate_series(1, 5000) i`;
  await admin`analyze audit_events`;
}, 120_000);
afterAll(() => database?.drop());

/** The plan of `statement` as the API role, in a transaction scoped to a's workspace, as JSON text. */
const plan = (statement: string) =>
  app.begin(async (tx) => {
    await tx`select set_config('app.workspace_id', ${a.workspaceId}, true),
                    set_config('app.principal_id', ${a.principalId}, true),
                    set_config('app.acts_as', ${a.principalId}, true)`;
    await tx`set local enable_seqscan = off`;
    return JSON.stringify(await tx.unsafe(`explain (format json) ${statement}`));
  });

it("reads the index for an agent's restore of a retired memory, which follows its merges", async () => {
  // The merge half of restore.ts's chain of what a memory's merges and rewrites led into.
  const statement = `
    select (e.detail->>'into')::uuid as into_id, e.seq from audit_events e
     where e.workspace_id = '${a.workspaceId}' and e.action = 'memory.merge'
       and e.resource_id = '${randomUUID()}' and e.detail->>'into' is not null`;
  expect(await plan(statement)).toContain(INDEX);
});

it('reads the index for the last forget or restore of each memory that chain reached', async () => {
  // restore.ts's lateral read of the last memory.forget or memory.restore on each chain member.
  const statement = `
    select e.action, e.actor_principal_id as actor from audit_events e
     where e.workspace_id = '${a.workspaceId}'
       and e.action in ('memory.forget', 'memory.restore') and e.resource_id = '${randomUUID()}'
     order by e.seq desc limit 1`;
  expect(await plan(statement)).toContain(INDEX);
});
