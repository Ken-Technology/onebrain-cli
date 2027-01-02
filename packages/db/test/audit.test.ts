import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  auditEvents,
  type Caller,
  type Db,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let a: Caller;
let b: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
});
afterAll(() => database?.drop());

const event = (caller: Caller, action: string) => ({
  workspaceId: caller.workspaceId,
  actorPrincipalId: caller.principalId,
  action,
  resourceKind: 'file',
  requestId: caller.requestId,
  detail: { count: 1 },
});
const chain = (workspaceId: string) => admin.$client`
  select seq, prev_hash, hash,
    encode(sha256(convert_to(prev_hash || audit_canonical(e), 'UTF8')), 'hex') as expected
  from audit_events e where workspace_id = ${workspaceId} order by seq`;

// seq 1 of each workspace is seed()'s membership insert, which sql/92-access-audit.sql records as
// access.change. The test's own events follow it.
describe('audit_events', () => {
  it('numbers and chains events per workspace', async () => {
    await withPrincipal(app, a, (tx) => tx.insert(auditEvents).values(event(a, 'file.write')));
    await withPrincipal(app, a, (tx) => tx.insert(auditEvents).values(event(a, 'file.read')));
    await withPrincipal(app, b, (tx) => tx.insert(auditEvents).values(event(b, 'file.write')));
    const rows = await chain(a.workspaceId);
    expect(rows.map((row) => Number(row.seq))).toEqual([1, 2, 3]);
    expect(rows[0]?.prev_hash).toBe('');
    expect(rows[1]?.prev_hash).toBe(rows[0]?.hash);
    for (const row of rows) expect(row.hash).toBe(row.expected);
    expect((await chain(b.workspaceId)).map((row) => Number(row.seq))).toEqual([1, 2]);
  });

  it('ignores a seq and a hash sent by the caller', async () => {
    await withPrincipal(app, a, (tx) =>
      tx.insert(auditEvents).values({ ...event(a, 'search'), seq: 99, prevHash: 'x', hash: 'y' }),
    );
    const rows = await chain(a.workspaceId);
    expect(Number(rows.at(-1)?.seq)).toBe(4);
    expect(rows.at(-1)?.hash).toBe(rows.at(-1)?.expected);
  });

  it('keeps one unbroken chain when events are written at the same moment', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        withPrincipal(app, b, (tx) => tx.insert(auditEvents).values(event(b, `burst.${i}`))),
      ),
    );
    const rows = await chain(b.workspaceId);
    expect(rows.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    rows.forEach((row, i) => {
      expect(row.prev_hash).toBe(i === 0 ? '' : rows[i - 1]?.hash);
      expect(row.hash).toBe(row.expected);
    });
  });

  it('cannot be changed or removed by the app role or the worker role', async () => {
    await expect(
      withPrincipal(app, a, (tx) => tx.update(auditEvents).set({ action: 'x' })),
    ).rejects.toThrow();
    await expect(withPrincipal(app, a, (tx) => tx.delete(auditEvents))).rejects.toThrow();
    await expect(
      withWorkspaceWorker(worker, a.workspaceId, (tx) => tx.delete(auditEvents)),
    ).rejects.toThrow();
  });
});
