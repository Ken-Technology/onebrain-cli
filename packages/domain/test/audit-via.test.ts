// audit_events.via: recordAudit stores the caller's channel, outside the hash chain. And the id it gives.
import type { Db } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { auditOf, recordAudit } from '../src/audit/record.ts';
import { testCaller } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let workspaceId: string;
let principalId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  const [org] = await admin.$client`insert into organizations (name) values ('via') returning id`;
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'Via', 'via@test') returning id`;
  const [workspace] = await admin.$client`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'via', 'via') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${workspace?.id}, ${user?.id}, 'admin')`;
  workspaceId = workspace?.id;
  principalId = user?.id;
});
afterAll(() => database?.drop());

it('stores the channel of each caller, and the chain does not cover it', async () => {
  for (const via of ['rest', 'mcp', 'cli', 'worker']) {
    const caller = testCaller({ principalId, workspaceId, via });
    await withPrincipal(app, caller, (tx) =>
      recordAudit(tx, caller, { action: 'test.via', resourceKind: 'test' }),
    );
  }
  const rows = await admin.$client`
    select via from audit_events
     where workspace_id = ${workspaceId} and action = 'test.via' order by seq`;
  expect(rows.map((row) => row.via)).toEqual(['rest', 'mcp', 'cli', 'worker']);
  // Outside the chain: changing it leaves the chain whole (audit_verify answers null).
  await admin.$client`update audit_events set via = 'changed' where workspace_id = ${workspaceId}`;
  const [verified] = await admin.$client`select audit_verify(${workspaceId}::uuid) as broken`;
  expect(verified?.broken).toBeNull();
});

it('gives an event an id that starts with its time, so events lie next to each other', async () => {
  // DEV-35179: a random id read a page of the primary key from the disk for every event.
  const clock = async () => {
    const [row] = await admin.$client`
      select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`;
    return Number(row?.ms);
  };
  const caller = testCaller({ principalId, workspaceId });
  const event = auditOf(caller, { action: 'test.id', resourceKind: 'test' });
  const before = await clock();
  await withPrincipal(app, caller, async (tx) => {
    // The statement holds no id of its own: it may run twice.
    await tx.execute(event);
    await tx.execute(event);
  });
  const after = await clock();
  const rows = await admin.$client`
    select id from audit_events where workspace_id = ${workspaceId} and action = 'test.id'`;
  expect(rows).toHaveLength(2);
  for (const { id } of rows) {
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const at = Number.parseInt(String(id).replace('-', '').slice(0, 12), 16);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(after);
  }
});
