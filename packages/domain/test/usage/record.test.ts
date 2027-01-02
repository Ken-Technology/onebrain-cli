import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { recordUse } from '../../src/usage/record.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

// The insert policy (task 01, usage_events_app_insert) admits a use only of an item the caller can
// read, so every event below names a real memory or file in clients/acme, which a@test reads.
let fx: Fixture;
let memoryId: string;
let fileId: string;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  const saved = await remember(fx.ctx, fx.asA, {
    text: 'Acme pays monthly by card',
    folder: 'clients/acme',
  });
  memoryId = saved.memory.id;
  await putFile(fx.ctx, fx.asA, {
    path: 'clients/acme/overview.md',
    body: 'Renewal is in March.',
    baseVersion: 0,
  });
  const [file] = await fx.admin.execute<{ id: string }>(
    sql`select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/acme/overview.md'`,
  );
  fileId = file?.id as string;
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from usage_events`);
});

type Row = {
  workspace_id: string;
  item_kind: string;
  item_id: string;
  principal_id: string;
  event: string;
  request_id: string | null;
  rolled_at: string | null;
};
const rows = () =>
  fx.admin.execute<Row>(sql`
    select workspace_id, item_kind, item_id, principal_id, event, request_id, rolled_at
      from usage_events order by item_kind, item_id, event`);
const asA = () => ({ workspaceId: fx.kenso, principalId: fx.a });

describe('recordUse', () => {
  it('inserts one row per event, as the caller, with the request id', async () => {
    const requestId = randomUUID();
    await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      recordUse(
        tx,
        asA(),
        [
          { kind: 'memory', id: memoryId, event: 'shown' },
          { kind: 'memory', id: memoryId, event: 'read' },
          { kind: 'file', id: fileId, event: 'shown' },
        ],
        requestId,
      ),
    );
    const found = await rows();
    expect(found).toHaveLength(3);
    for (const row of found) {
      expect(row).toMatchObject({
        workspace_id: fx.kenso,
        principal_id: fx.a,
        request_id: requestId,
        rolled_at: null,
      });
    }
    expect(found.map((row) => `${row.item_kind}:${row.item_id}:${row.event}`).sort()).toEqual(
      [`file:${fileId}:shown`, `memory:${memoryId}:read`, `memory:${memoryId}:shown`].sort(),
    );
  });

  it('stores no request id when none is given', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      recordUse(tx, asA(), [{ kind: 'file', id: fileId, event: 'feedback_useful' }]),
    );
    expect(await rows()).toMatchObject([
      { item_kind: 'file', item_id: fileId, event: 'feedback_useful', request_id: null },
    ]);
  });

  it('writes the same event of the same item once per call', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      recordUse(tx, asA(), [
        { kind: 'memory', id: memoryId, event: 'shown' },
        { kind: 'memory', id: memoryId, event: 'shown' },
      ]),
    );
    expect(await rows()).toHaveLength(1);
  });

  // DEV-32571: the brief at each session's start and the recall before each prompt show the same few
  // memories again and again. archiveWhileOff asks only whether two people were shown one lately.
  it('writes a shown once a day for a caller and an item, and every other event each time', async () => {
    const use = (caller: typeof fx.asA, id = memoryId) =>
      withPrincipal(fx.ctx.db, caller, (tx) =>
        recordUse(tx, { workspaceId: fx.kenso, principalId: caller.principalId }, [
          { kind: 'memory', id, event: 'shown' },
          { kind: 'file', id: fileId, event: 'shown' },
          { kind: 'memory', id, event: 'read' },
        ]),
      );
    const count = async () => {
      const found = (await rows()).map((row) => `${row.item_kind} ${row.event}`);
      return Object.fromEntries(
        [...new Set(found)].map((one) => [one, found.filter((each) => each === one).length]),
      );
    };
    await use(fx.asA);
    await use(fx.asA);
    expect(await count()).toEqual({ 'file shown': 1, 'memory shown': 1, 'memory read': 2 });
    // Another caller is counted for themselves: two of them keep a memory from the archive.
    await use(fx.asAgent);
    expect(await count()).toEqual({ 'file shown': 2, 'memory shown': 2, 'memory read': 3 });
    // An item nobody was shown today is new, beside one that is not.
    const other = await remember(fx.ctx, fx.asA, {
      text: 'Acme has two offices',
      folder: 'clients/acme',
    });
    await use(fx.asA, other.memory.id);
    expect(await count()).toEqual({ 'file shown': 2, 'memory shown': 3, 'memory read': 4 });
    // The day is one of UTC, and the next one counts again.
    await fx.admin.execute(sql`
      update usage_events set at = date_trunc('day', now(), 'UTC') - interval '1 second'`);
    await use(fx.asA);
    expect(await count()).toEqual({ 'file shown': 3, 'memory shown': 4, 'memory read': 5 });
  });

  it('tells a caller of their own shows alone', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      recordUse(tx, asA(), [{ kind: 'memory', id: memoryId, event: 'shown' }]),
    );
    const today = (caller: typeof fx.asA) =>
      withPrincipal(fx.ctx.db, caller, async (tx) => [
        ...(await tx.execute(sql`
          select item_id from usage_shown_today('{memory,file}', ${`{${memoryId},${fileId}}`}::uuid[])`)),
      ]);
    expect(await today(fx.asA)).toEqual([{ item_id: memoryId }]);
    expect(await today(fx.asAgent)).toEqual([]);
  });

  it('runs no statement for no events', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => recordUse(tx, asA(), []));
    expect(await rows()).toHaveLength(0);
  });

  it('records an agent as itself, not as the person who owns it', async () => {
    await withPrincipal(fx.ctx.db, fx.asAgent, (tx) =>
      recordUse(tx, { workspaceId: fx.kenso, principalId: fx.agentId }, [
        { kind: 'memory', id: memoryId, event: 'read' },
      ]),
    );
    expect(await rows()).toMatchObject([{ principal_id: fx.agentId, event: 'read' }]);
  });

  it('is refused a row for another principal', async () => {
    await expect(
      withPrincipal(fx.ctx.db, fx.asA, (tx) =>
        recordUse(tx, { workspaceId: fx.kenso, principalId: fx.b }, [
          { kind: 'memory', id: memoryId, event: 'read' },
        ]),
      ),
    ).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
  });

  it('is refused a row in another workspace', async () => {
    await expect(
      withPrincipal(fx.ctx.db, fx.asA, (tx) =>
        recordUse(tx, { workspaceId: fx.other, principalId: fx.a }, [
          { kind: 'memory', id: memoryId, event: 'read' },
        ]),
      ),
    ).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
  });

  it('is refused a use of an item the caller cannot read', async () => {
    for (const kind of ['memory', 'file'] as const) {
      await expect(
        withPrincipal(fx.ctx.db, fx.asA, (tx) =>
          recordUse(tx, asA(), [{ kind, id: randomUUID(), event: 'feedback_wrong' }]),
        ),
      ).rejects.toThrow();
    }
    expect(await rows()).toHaveLength(0);
  });

  it('is refused an event that is not on the list', async () => {
    await expect(
      withPrincipal(fx.ctx.db, fx.asA, (tx) =>
        recordUse(tx, asA(), [{ kind: 'memory', id: memoryId, event: 'liked' as never }]),
      ),
    ).rejects.toThrow();
  });

  it('records no audit event', async () => {
    const [before] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from audit_events`,
    );
    await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      recordUse(tx, asA(), [{ kind: 'memory', id: memoryId, event: 'shown' }]),
    );
    const [after] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from audit_events`,
    );
    expect(after?.n).toBe(before?.n);
  });
});
