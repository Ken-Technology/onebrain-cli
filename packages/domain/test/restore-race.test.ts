// Web wiring, Stage 3, task 65: a restore against the daily purge and against the other writers
// of the tree. Every race but the last is ordered by locks, never by sleeping: the call that goes
// first runs up to its audit event, the last statement of its transaction, and stops there
// because another connection holds the workspace's audit lock (./tree-invariant.ts). Its row
// locks are held and nothing is committed. Then the second call starts, and the test waits until
// Postgres shows it waiting too, before it lets both finish.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { busyError, DomainError, fromDatabaseError } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { DELETED_KEEP_DAYS } from '../src/lifecycle/purge.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { listDeleted } from '../src/tree/deleted.ts';
import { createFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import { restoreNode } from '../src/tree/restore.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';
import { brokenNodes, hold, holdAudit, holdNode, untilWaiting } from './tree-invariant.ts';

let fx: Fixture;
let admin: Caller;

const adminSql = () => fx.admin.$client;
/** The same caller on a request of its own. */
const again = (caller: Caller): Caller => ({ ...caller, requestId: crypto.randomUUID() });
const write = (path: string, by: Caller = fx.asA) =>
  putFile(fx.ctx, by, { path, body: `# ${path}`, baseVersion: 0 });
/** Ages every row deleted at or under `path` by `days`, as the purge tests do. */
const age = (path: string, days: number) =>
  fx.admin.execute(sql`
    update nodes set deleted_at = deleted_at - make_interval(days => ${days})
     where workspace_id = ${fx.kenso} and deleted_at is not null
       and (path = ${path} or starts_with(path, ${`${path}/`}))`);
const deletedId = async (path: string) =>
  (
    await fx.admin.execute<{ id: string }>(sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = ${path}
         and deleted_at is not null order by deleted_at desc limit 1`)
  )[0]?.id as string;
/** One call of purge_deleted as the worker, as packages/domain/test/lifecycle-purge.test.ts calls it. */
const callPurge = () =>
  fx.deps.db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
    const [row] = await tx.execute<{ purged_nodes: number }>(
      sql`select * from purge_deleted(${fx.kenso}::uuid, now(), 500::int)`,
    );
    return Number(row?.purged_nodes);
  });
/** Resolves once the node's thirty days are over on the database's clock. */
const untilPast = async (id: string) => {
  for (;;) {
    const [clock] = await fx.admin.execute<{ past: boolean }>(sql`
      select now() - make_interval(days => ${DELETED_KEEP_DAYS}) > deleted_at as past
        from nodes where id = ${id}`);
    if (clock?.past) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};
const rowsAt = async (path: string) =>
  (
    await fx.admin.execute<{ live: number; deleted: number }>(sql`
      select (count(*) filter (where deleted_at is null))::int as live,
             (count(*) filter (where deleted_at is not null))::int as deleted
        from nodes where workspace_id = ${fx.kenso}
         and (path = ${path} or starts_with(path, ${`${path}/`}))`)
  )[0];

beforeAll(async () => {
  fx = await setup();
  admin = await addAdmin(fx);
});
afterAll(() => fx?.close());

describe('a restore against the daily purge', () => {
  it('a restore that holds a batch on its thirtieth day keeps it: the purge that picked it meanwhile removes nothing', async () => {
    await write('edge/a.md');
    await write('edge/b.md');
    await deleteNode(fx.ctx, admin, { path: 'edge' });
    const id = await deletedId('edge');
    // Deleted 30 days ago less a few seconds: restorable by a restore that starts now, and the
    // purge's once those seconds have passed on the database's clock.
    await fx.admin.execute(sql`
      update nodes set deleted_at = now() - make_interval(days => ${DELETED_KEEP_DAYS}, secs => -6)
       where workspace_id = ${fx.kenso} and deleted_at is not null
         and (path = 'edge' or starts_with(path, 'edge/'))`);
    const audit = await holdAudit(adminSql(), fx.kenso);
    let purging: Promise<number> = Promise.resolve(-1);
    const restoring = restoreNode(fx.ctx, admin, { id }); // stops at its audit event, rows held
    restoring.catch(() => {});
    try {
      await untilWaiting(adminSql(), 1);
      await untilPast(id); // the thirtieth day ends
      purging = callPurge(); // picks the batch, then waits for its rows
      purging.catch(() => {});
      await untilWaiting(adminSql(), 2);
    } finally {
      await audit.release();
    }
    expect((await restoring).restored).toBe(3);
    expect(await purging).toBe(0);
    expect(await rowsAt('edge')).toEqual({ live: 3, deleted: 0 });
    expect(await getFile(fx.ctx, admin, { path: 'edge/a.md' })).toMatchObject({ version: 1 });
    expect(await brokenNodes(adminSql(), fx.kenso)).toEqual([]);
  }, 60_000);

  it('a restore that waited for its rows past the thirtieth day answers 404: a purge may hold part of the batch by then', async () => {
    await write('late/a.md');
    await write('late/b.md');
    await deleteNode(fx.ctx, admin, { path: 'late' });
    const id = await deletedId('late');
    await fx.admin.execute(sql`
      update nodes set deleted_at = now() - make_interval(days => ${DELETED_KEEP_DAYS}, secs => -6)
       where workspace_id = ${fx.kenso} and deleted_at is not null
         and (path = 'late' or starts_with(path, 'late/'))`);
    const row = await holdNode(adminSql(), id);
    const restoring = restoreNode(fx.ctx, admin, { id }); // may restore it, waits for the row
    restoring.catch(() => {});
    try {
      await untilWaiting(adminSql(), 1);
      await untilPast(id);
    } finally {
      await row.release();
    }
    await expect(restoring).rejects.toMatchObject({ code: 'not_found' });
    expect(await rowsAt('late')).toEqual({ live: 0, deleted: 3 });
  }, 60_000);

  it('after the purge took a row, a restore answers 404 and the list no longer holds it', async () => {
    await write('purged/x.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'purged/x.md' });
    const id = await deletedId('purged/x.md');
    await age('purged/x.md', DELETED_KEEP_DAYS + 1);
    expect(await callPurge()).toBeGreaterThanOrEqual(1);
    await expect(restoreNode(fx.ctx, admin, { id })).rejects.toMatchObject({ code: 'not_found' });
    expect((await listDeleted(fx.ctx, admin, { under: 'purged' })).data).toEqual([]);
  });

  it('a batch removed while a restore waits for its rows: the restore answers 404', async () => {
    await write('swept/a.md');
    await write('swept/b.md');
    await deleteNode(fx.ctx, admin, { path: 'swept' });
    const id = await deletedId('swept');
    // What the purge does to the rows it picked, held open as its transaction would be.
    const purge = await hold(
      adminSql(),
      (tx) => tx`
        delete from nodes where workspace_id = ${fx.kenso}
           and (id = ${id} or ancestors @> array[${id}::uuid])`,
    );
    const restoring = restoreNode(fx.ctx, admin, { id }); // read the batch, waits for its rows
    restoring.catch(() => {});
    try {
      await untilWaiting(adminSql(), 1);
    } finally {
      await purge.release();
    }
    await expect(restoring).rejects.toMatchObject({ code: 'not_found' });
    expect(await rowsAt('swept')).toEqual({ live: 0, deleted: 0 });
  });
});

describe('a restore against other writers', () => {
  it('two restores of one delete: one brings it back, the other gets 404', async () => {
    await write('twice/a.md');
    await deleteNode(fx.ctx, admin, { path: 'twice' });
    const id = await deletedId('twice');
    const audit = await holdAudit(adminSql(), fx.kenso);
    const one = restoreNode(fx.ctx, admin, { id });
    one.catch(() => {});
    let two: Promise<unknown> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      two = restoreNode(fx.ctx, again(admin), { id });
      two.catch(() => {});
      await untilWaiting(adminSql(), 2);
    } finally {
      await audit.release();
    }
    const [went, came] = await Promise.allSettled([one, two]);
    expect(went.status).toBe('fulfilled');
    expect(came).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
    expect(await rowsAt('twice')).toEqual({ live: 2, deleted: 0 });
  });

  it('a delete of the parent that commits first: the restore answers 404 and nothing is live under a deleted folder', async () => {
    await write('parent/child/x.md');
    await write('parent/keep.md');
    await deleteNode(fx.ctx, admin, { path: 'parent/child' });
    const id = await deletedId('parent/child');
    const audit = await holdAudit(adminSql(), fx.kenso);
    const deleting = deleteNode(fx.ctx, admin, { path: 'parent' }); // holds parent and what is live under it
    deleting.catch(() => {});
    let restoring: Promise<unknown> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      restoring = restoreNode(fx.ctx, again(admin), { id });
      restoring.catch(() => {});
      await untilWaiting(adminSql(), 2);
    } finally {
      await audit.release();
    }
    const [went, came] = await Promise.allSettled([deleting, restoring]);
    expect(went.status).toBe('fulfilled');
    expect(came).toMatchObject({ status: 'rejected', reason: { code: 'not_found' } });
    expect(await rowsAt('parent')).toMatchObject({ live: 0 });
    expect(await brokenNodes(adminSql(), fx.kenso)).toEqual([]);
  });

  it('a restore that commits first: the delete of the parent takes the restored rows with it', async () => {
    await write('holder/child/x.md');
    await deleteNode(fx.ctx, admin, { path: 'holder/child' });
    const id = await deletedId('holder/child');
    const audit = await holdAudit(adminSql(), fx.kenso);
    const restoring = restoreNode(fx.ctx, admin, { id });
    restoring.catch(() => {});
    let deleting: Promise<unknown> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      deleting = deleteNode(fx.ctx, again(admin), { path: 'holder' });
      deleting.catch(() => {});
      await untilWaiting(adminSql(), 2);
    } finally {
      await audit.release();
    }
    const settled = await Promise.allSettled([restoring, deleting]);
    expect(settled.map((one) => one.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await rowsAt('holder')).toMatchObject({ live: 0 });
    expect(await brokenNodes(adminSql(), fx.kenso)).toEqual([]);
  });

  it('a restore and a move of the folder above, started together ten times: each ends done or busy, never broken', async () => {
    const codeOf = (reason: unknown) =>
      reason instanceof DomainError
        ? reason.code
        : (busyError(reason)?.code ?? fromDatabaseError(reason)?.code ?? 'error');
    for (let round = 0; round < 10; round += 1) {
      const top = `mv${round}`;
      await write(`${top}/box/in/x.md`);
      await createFolder(fx.ctx, admin, { path: `${top}/shelf` });
      await deleteNode(fx.ctx, admin, { path: `${top}/box/in` });
      const id = await deletedId(`${top}/box/in`);
      const settled = await Promise.allSettled([
        restoreNode(fx.ctx, admin, { id }),
        moveNode(fx.ctx, again(admin), { path: `${top}/box`, to: `${top}/shelf/box` }),
      ]);
      for (const one of settled) {
        if (one.status === 'rejected') expect(['busy', 'conflict']).toContain(codeOf(one.reason));
      }
      expect(await brokenNodes(adminSql(), fx.kenso)).toEqual([]);
      // Wherever the folder ended up, what was restored sits under it, and nothing is left
      // behind at a path that no longer exists.
      const [row] = await fx.admin.execute<{ path: string; live: boolean }>(sql`
        select path, deleted_at is null as live from nodes where id = ${id}`);
      const box = settled[1].status === 'fulfilled' ? `${top}/shelf/box` : `${top}/box`;
      expect(row).toEqual({ path: `${box}/in`, live: settled[0].status === 'fulfilled' });
    }
  }, 120_000);
});
