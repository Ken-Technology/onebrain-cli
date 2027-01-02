// packages/db/sql/322-stier-audit-rewrite-index.sql (task 210): restore's walks over the dream time
// step's rewrites look memory.rewrite events up by the memory they supersede through
// audit_events_rewrite_supersedes_idx, not by reading the workspace's whole log. The log holds a few
// thousand analyzed events, most of other actions, and sequential scans are off, so the planner
// weighs the index against walking audit_events_seq_unique.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const INDEX = 'audit_events_rewrite_supersedes_idx';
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
           case when i % 100 = 0 then 'memory.rewrite' else 'file.read' end,
           'memory', gen_random_uuid(), 'test',
           case when i % 100 = 0 then jsonb_build_object('supersedes', gen_random_uuid()::text)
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

it("reads the index for the walk every restore makes over the memory's rewrites", async () => {
  // packages/domain/src/memories/restore.ts, the chain of the rewrites it retires, word for word.
  const statement = `
    with recursive chain (id) as (
      select '${randomUUID()}'::uuid
      union
      select m.id from chain c
        join audit_events e on e.workspace_id = '${a.workspaceId}'
                           and e.action = 'memory.rewrite' and e.detail->>'supersedes' = c.id::text
        join memories m on m.workspace_id = e.workspace_id and m.id = e.resource_id
                       and m.supersedes_id = c.id
    )
    select id from chain`;
  expect(await plan(statement)).toContain(INDEX);
});

it("reads the index for an agent's restore of a retired memory, which follows its rewrites", async () => {
  // The rewrite half of restore.ts's chain of what a memory's merges and rewrites led into.
  const statement = `
    select e.resource_id, e.seq from audit_events e
     where e.workspace_id = '${a.workspaceId}' and e.action = 'memory.rewrite'
       and e.detail->>'supersedes' = '${randomUUID()}'`;
  expect(await plan(statement)).toContain(INDEX);
});
