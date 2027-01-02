// packages/db/sql/40-audit-verify.sql: audit_heads(), which the daily audit-anchor job calls, finds
// each workspace's last event through audit_events_seq_unique, one lookup per workspace, instead
// of sorting the whole log (DEV-17159: a seq scan and a sort that spills to disk on a large log).
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Sql;
let worker: Sql;
const callers: Caller[] = [];
let empty: string;

beforeAll(async () => {
  database = await createTestDatabase();
  const db = database.connect('admin');
  admin = db.$client;
  worker = database.connect('worker').$client;
  for (const slug of ['a', 'b']) callers.push(await seed(db, slug));
  for (const [n, caller] of callers.entries()) {
    await admin`
      insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id)
      select ${caller.workspaceId}, ${caller.principalId}, 'file.read', 'file', 'test'
        from generate_series(1, ${3000 + n})`;
  }
  // A workspace with no member and no event: it has no head.
  const [org] = await admin`insert into organizations (name) values ('empty') returning id`;
  const [made] = await admin<{ id: string }[]>`
    insert into workspaces (organization_id, name, slug)
    values (${org?.id}, 'empty', 'empty') returning id`;
  empty = made?.id as string;
  await admin`analyze audit_events`;
  await admin`analyze workspaces`;
}, 120_000);
afterAll(() => database?.drop());

it('reads each workspace head through audit_events_seq_unique, with no sort', async () => {
  // The function's own body: explain of a call to a definer function does not show the plan inside.
  const [fn] = await admin<{ prosrc: string }[]>`
    select prosrc from pg_proc where proname = 'audit_heads'`;
  const body = fn?.prosrc ?? '';
  expect(body).toContain('audit_events');
  const plan = JSON.stringify(await admin.unsafe(`explain (format json) ${body}`));
  expect(plan).toContain('audit_events_seq_unique');
  expect(plan).not.toMatch(/"Node Type":"(Incremental )?Sort"/);
});

it('returns the last seq and hash of every workspace with a log, as the worker', async () => {
  const heads = await worker<{ workspace_id: string; seq: string; hash: string }[]>`
    select workspace_id, seq, hash from audit_heads() order by seq`;
  // What the function returned before DEV-17159, read here as the superuser.
  const expected = await admin<{ workspace_id: string; seq: string; hash: string }[]>`
    select distinct on (workspace_id) workspace_id, seq, hash
      from audit_events order by workspace_id, seq desc`;
  const byWorkspace = (x: { workspace_id: string }, y: { workspace_id: string }) =>
    x.workspace_id.localeCompare(y.workspace_id);
  expect([...heads].sort(byWorkspace)).toEqual([...expected].sort(byWorkspace));
  expect(heads.map((head) => head.workspace_id).sort()).toEqual(
    callers.map((caller) => caller.workspaceId).sort(),
  );
  expect(heads.map((head) => head.workspace_id)).not.toContain(empty);
  // seed() adds the admin as a member, which records an event of its own before these.
  expect(heads.map((head) => Number(head.seq))).toEqual([3001, 3002]);
});
