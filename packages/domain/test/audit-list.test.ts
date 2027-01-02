import { randomUUID } from 'node:crypto';
import { auditEvents, type Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AuditFilters, listAudit } from '../src/audit/list.ts';
import { verifyAudit } from '../src/audit/verify.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';

let database: TestDatabase;
let seed: Db;
let ctx: Ctx;
const id = { workspace: '', admin: '', b: '', c: '', d: '', e: '', f: '' };
const F1 = randomUUID();
const F2 = randomUUID();
const G1 = randomUUID();

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}

// No workspace_members rows: their insert writes an access.change event, and these tests pin seq.
// The twelve events below are seq 1 to 12, in this order:
//   1-4   b@test   file.read     file  F1   2026-01-10
//   5-8   admin    file.write    file  F2   5 at 2026-02-01T00:00:00Z exactly, 6-8 on 2026-02-10
//   9     b@test   access.denied route -    2026-03-01T00:00:00Z exactly, outcome denied
//   10-12 admin    grant.put     grant G1   2026-03-15
beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app') } as unknown as Ctx;
  const org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.workspace = await one(
    sql`insert into workspaces (organization_id, name, slug) values (${org}, 'Kenso', 'kenso') returning id`,
  );
  id.admin = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'admin@test', 'Admin') returning id`,
  );
  id.b = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'b@test', 'B') returning id`,
  );
  // Two more admins, for the reads each person records.
  id.c = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'c@test', 'C') returning id`,
  );
  id.d = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'd@test', 'D') returning id`,
  );
  id.e = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'e@test', 'E') returning id`,
  );
  id.f = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'f@test', 'F') returning id`,
  );
  const event = (
    actor: string,
    action: string,
    resourceKind: string,
    resourceId: string | null,
    at: string,
    outcome: 'ok' | 'denied' = 'ok',
  ) =>
    seed.insert(auditEvents).values({
      workspaceId: id.workspace,
      actorPrincipalId: actor,
      action,
      resourceKind,
      resourceId,
      requestId: randomUUID(),
      outcome,
      occurredAt: new Date(at),
    });
  for (const minute of [1, 2, 3, 4]) {
    await event(id.b, 'file.read', 'file', F1, `2026-01-10T10:0${minute}:00Z`);
  }
  await event(id.admin, 'file.write', 'file', F2, '2026-02-01T00:00:00Z');
  for (const minute of [1, 2, 3]) {
    await event(id.admin, 'file.write', 'file', F2, `2026-02-10T10:0${minute}:00Z`);
  }
  await event(id.b, 'access.denied', 'route', null, '2026-03-01T00:00:00Z', 'denied');
  for (const minute of [1, 2, 3]) {
    await event(id.admin, 'grant.put', 'grant', G1, `2026-03-15T10:0${minute}:00Z`);
  }
});
afterAll(() => database?.drop());

const asAdmin = () => testCaller({ principalId: id.admin, workspaceId: id.workspace });
/**
 * The first call records an audit.read event, seq 13, and the calls after it within 10 minutes
 * record none: cursor 13 reads the seeded twelve only.
 */
const page = (input: AuditFilters & { limit?: number; cursor?: string }, scanRows?: number) =>
  listAudit(ctx, asAdmin(), { cursor: '13', ...input }, scanRows);
const seqs = async (input: AuditFilters & { limit?: number; cursor?: string }) =>
  (await page(input)).data.map((e) => e.seq);

describe('listAudit filters', () => {
  it('reads the seeded log as seq 1 to 12, newest first', async () => {
    const all = await page({ limit: 200 });
    expect(all.data.map((e) => e.seq)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(all.nextCursor).toBeNull();
  });

  it('filters by actor, by resource kind and id, and by outcome', async () => {
    expect(await seqs({ actor: id.b })).toEqual([9, 4, 3, 2, 1]);
    expect(await seqs({ actor: id.b.toUpperCase() })).toEqual([9, 4, 3, 2, 1]);
    expect(await seqs({ resourceKind: 'file', resourceId: F2 })).toEqual([8, 7, 6, 5]);
    expect(await seqs({ resourceKind: 'grant' })).toEqual([12, 11, 10]);
    expect(await seqs({ resourceKind: 'no-such-kind' })).toEqual([]);
    expect(await seqs({ outcome: 'denied' })).toEqual([9]);
    expect(await seqs({ actor: id.b, outcome: 'ok' })).toEqual([4, 3, 2, 1]);
    expect(await seqs({ action: 'grant.put', resourceId: G1 })).toEqual([12, 11, 10]);
    expect(await seqs({ actor: id.admin, resourceId: F1 })).toEqual([]);
  });

  it('takes an empty value as no filter', async () => {
    const all = await page({ actor: '', resourceKind: '', outcome: '', since: '', until: '' });
    expect([all.data.length, all.nextCursor]).toEqual([12, null]);
  });

  it('takes since as inclusive and until as exclusive', async () => {
    expect(await seqs({ since: '2026-02-01T00:00:00Z', until: '2026-03-01T00:00:00Z' })).toEqual([
      8, 7, 6, 5,
    ]);
    expect(
      await seqs({ since: '2026-02-01T01:00:00+01:00', until: '2026-03-01T00:00:00.000Z' }),
    ).toEqual([8, 7, 6, 5]);
    expect(await seqs({ since: '2026-03-01T00:00:00Z', actor: id.b })).toEqual([9]);
    expect(await seqs({ until: '2026-01-11' })).toEqual([4, 3, 2, 1]);
  });

  it('pages a filter with limit and cursor', async () => {
    const first = await page({ actor: id.b, limit: 2 });
    expect([first.data.map((e) => e.seq), first.nextCursor]).toEqual([[9, 4], '4']);
    const second = await page({ actor: id.b, limit: 2, cursor: '4' });
    expect([second.data.map((e) => e.seq), second.nextCursor]).toEqual([[3, 2], '2']);
    const third = await page({ actor: id.b, limit: 2, cursor: '2' });
    expect([third.data.map((e) => e.seq), third.nextCursor]).toEqual([[1], null]);
  });

  it('reads at most scanRows events behind the cursor and says where it stopped', async () => {
    // Window [7, 13): only 9 is b@test's. Older events were not read, so the cursor is 7.
    const first = await page({ actor: id.b }, 6);
    expect([first.data.map((e) => e.seq), first.nextCursor]).toEqual([[9], '7']);
    // Window [1, 7): the start of the log, so no cursor.
    const second = await page({ actor: id.b, cursor: '7' }, 6);
    expect([second.data.map((e) => e.seq), second.nextCursor]).toEqual([[4, 3, 2, 1], null]);
    // A window with no match is an empty page that still points older.
    const empty = await page({ outcome: 'denied', cursor: '9' }, 3);
    expect([empty.data, empty.nextCursor]).toEqual([[], '6']);
    // A full page inside the window points at its last event, as an unfiltered page does.
    const full = await page({ resourceKind: 'grant', limit: 2 }, 6);
    expect([full.data.map((e) => e.seq), full.nextCursor]).toEqual([[12, 11], '11']);
  });

  it('starts the window at the newest event when there is no cursor', async () => {
    // The log now holds the twelve and the first call's audit.read, seq 13. The window behind the
    // newest event is 11 to 13: two of admin's grant.put and the read, so b@test has nothing there.
    const peek = await listAudit(ctx, asAdmin(), { limit: 1 });
    expect(peek.data.map((e) => [e.seq, e.action])).toEqual([[13, 'audit.read']]);
    const reply = await listAudit(ctx, asAdmin(), { actor: id.b }, 3);
    expect([reply.data, reply.nextCursor]).toEqual([[], '11']);
  });

  it('does not bound a page without a filter', async () => {
    const all = await page({ limit: 200 }, 2);
    expect([all.data.length, all.nextCursor]).toEqual([12, null]);
  });

  it('refuses a value it cannot read', async () => {
    const bad: [AuditFilters, string][] = [
      [{ actor: 'not-a-uuid' }, 'actor is not an id'],
      [{ resourceId: 'x' }, 'resourceId is not an id'],
      [{ outcome: 'maybe' }, 'outcome is ok or denied'],
      [{ since: 'yesterday' }, 'since is not a time'],
      [{ since: '1700000000' }, 'since is not a time'],
      [{ since: '0000-01-01' }, 'since is not a time'],
      [{ until: 'soon' }, 'until is not a time'],
      [{ until: '2026-02-30T25:00:00Z' }, 'until is not a time'],
      [{ since: '2026-03-01T00:00:00Z', until: '2026-02-01T00:00:00Z' }, 'since is before until'],
      [{ since: '2026-03-01T00:00:00Z', until: '2026-03-01T00:00:00Z' }, 'since is before until'],
    ];
    for (const [input, message] of bad) {
      await expect(page(input)).rejects.toMatchObject({ code: 'invalid_request', message });
    }
  });

  it('is for workspace admins who are people', async () => {
    const editor = testCaller({ principalId: id.b, workspaceId: id.workspace, role: 'editor' });
    await expect(listAudit(ctx, editor, { actor: id.b })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('records audit.read with the count and no filter value', async () => {
    // c@test has read nothing yet: admin's reads a minute ago do not stand for theirs.
    await listAudit(ctx, testCaller({ principalId: id.c, workspaceId: id.workspace }), {
      cursor: '13',
      actor: id.b,
    });
    const [row] = await seed.execute<{ actor: string; action: string; detail: unknown }>(sql`
      select actor_principal_id as actor, action, detail from audit_events
       where workspace_id = ${id.workspace} order by seq desc limit 1`);
    expect(row).toEqual({ actor: id.c, action: 'audit.read', detail: { count: 5 } });
  });
});

describe('listAudit records its own reads', () => {
  /** The audit.read events of one person, oldest first: seq and the count each recorded. */
  const readsOf = async (principalId: string, workspaceId = id.workspace) =>
    Array.from(
      await seed.execute<{ seq: number; count: number }>(sql`
        select seq::int, (detail->>'count')::int as count from audit_events
         where workspace_id = ${workspaceId} and actor_principal_id = ${principalId}
           and action = 'audit.read'
         order by seq`),
    );

  it('records one audit.read per person in 10 minutes, whatever pages, filters or rereads', async () => {
    const before = await readsOf(id.admin);
    expect(before).toHaveLength(1); // seq 13, the file's first call
    // What the audit log page sends on open, Show older, a filter and a refocus that reads every
    // loaded page again.
    const first = await listAudit(ctx, asAdmin(), { limit: 5 });
    await listAudit(ctx, asAdmin(), { limit: 5, cursor: first.nextCursor as string });
    await listAudit(ctx, asAdmin(), { actor: id.b });
    await listAudit(ctx, asAdmin(), { limit: 5 });
    expect(await readsOf(id.admin)).toEqual(before);
  });

  it('records a read again once the last one recorded is 10 minutes old', async () => {
    await seed.insert(auditEvents).values({
      workspaceId: id.workspace,
      actorPrincipalId: id.d,
      action: 'audit.read',
      resourceKind: 'audit',
      requestId: randomUUID(),
      occurredAt: new Date(Date.now() - 10 * 60_000 - 1_000),
      detail: { count: 1 },
    });
    const asD = testCaller({ principalId: id.d, workspaceId: id.workspace });
    const { data } = await listAudit(ctx, asD, { limit: 2 });
    await listAudit(ctx, asD, { limit: 2 });
    const reads = await readsOf(id.d);
    expect(reads.map((read) => read.count)).toEqual([1, data.length]);
  });

  it("records a read in another workspace: one workspace's read does not stand for another's", async () => {
    expect((await readsOf(id.admin)).length).toBeGreaterThan(0); // admin read this workspace lately
    const org = await one(sql`insert into organizations (name) values ('Other') returning id`);
    const other = await one(
      sql`insert into workspaces (organization_id, name, slug) values (${org}, 'Other', 'other') returning id`,
    );
    const there = testCaller({ principalId: id.admin, workspaceId: other });
    await listAudit(ctx, there, { limit: 5 });
    await listAudit(ctx, there, { limit: 5 });
    expect(await readsOf(id.admin, other)).toHaveLength(1);
  });

  it('records the list read after a Check chain, and every Check chain', async () => {
    // A Check chain shows no events, so it does not stand for a read of the log (DEV-12857).
    const asE = testCaller({ principalId: id.e, workspaceId: id.workspace });
    const check = () => verifyAudit({ ...ctx, env: {} } as unknown as Ctx, asE);
    await check();
    const { data } = await listAudit(ctx, asE, { limit: 3 });
    await listAudit(ctx, asE, { limit: 3 });
    await check();
    const details = await seed.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
       where workspace_id = ${id.workspace} and actor_principal_id = ${id.e} and action = 'audit.read'
       order by seq`);
    expect(Array.from(details).map((row) => Object.keys(row.detail).sort())).toEqual([
      ['anchors', 'verify'],
      ['count'],
      ['anchors', 'verify'],
    ]);
    expect(details[1]?.detail).toEqual({ count: data.length });
  });

  // Last in the file: it writes 10,000 events.
  it('records a read whose last recorded read is older than the look back, however recent', async () => {
    await seed.insert(auditEvents).values({
      workspaceId: id.workspace,
      actorPrincipalId: id.f,
      action: 'audit.read',
      resourceKind: 'audit',
      requestId: randomUUID(),
      detail: { count: 1 },
    });
    await seed.execute(sql`
      insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id)
      select ${id.workspace}::uuid, ${id.b}::uuid, 'file.read', 'file', 'busy-' || g
        from generate_series(1, 10000) g`);
    const asF = testCaller({ principalId: id.f, workspaceId: id.workspace });
    const { data } = await listAudit(ctx, asF, { limit: 2 });
    await listAudit(ctx, asF, { limit: 2 });
    expect((await readsOf(id.f)).map((read) => read.count)).toEqual([1, data.length]);
  });
});
