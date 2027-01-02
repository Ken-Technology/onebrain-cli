// Why the workspace-delete job may start at its insert (PICKUP in apps/worker/src/pickup.ts,
// DEV-35560): its last statement deletes the workspace's row, and that waits for a write that is
// still open, which holds the row through its foreign key. The job then takes the write's row with
// the workspace. Without that lock a save that began before the request would outlive the delete.
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createWorkspaceKey } from '../../src/crypto/index.ts';
import { deleteWorkspace, runWorkspaceDelete } from '../../src/lifecycle/delete.ts';
import { remember } from '../../src/memories/remember.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { held, someoneWaits } from './held.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());
const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;

it('waits for a save that was open at the request, and deletes its memory with the workspace', async () => {
  const { id: org } = await one<{ id: string }>(
    sql`select organization_id as id from workspaces where id = ${fx.kenso}`,
  );
  const { id } = await one<{ id: string }>(sql`
    insert into workspaces (organization_id, name, slug) values (${org}, 'going', 'going')
    returning id`);
  await fx.admin.transaction((tx) => createWorkspaceKey(tx, fx.ctx, id));
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${id}, ${fx.a}, 'admin')`);
  const admin = { ...fx.asA, workspaceId: id, workspaceSlug: 'going', role: 'admin' as const };

  const save = held(fx.ctx.db);
  const saving = remember({ ...fx.ctx, db: save.db }, admin, {
    text: 'The plan is signed in May.',
  });
  saving.catch(() => {});
  try {
    await save.written;
    // The request does not wait for the save, and the job starts right after it.
    expect(await deleteWorkspace(fx.ctx, admin)).toEqual({ state: 'deleting' });
    let ended = false;
    const deleting = runWorkspaceDelete(fx.deps.db, id).finally(() => {
      ended = true;
    });
    deleting.catch(() => {});
    await someoneWaits(fx.admin, () => ended);
    // It waits: a job that ended here deleted the workspace under a save that then commits.
    expect(ended).toBe(false);
    save.release();
    await saving;
    expect(await deleting).toBe(true);
  } finally {
    save.release();
  }
  expect(
    await one(sql`
      select (select count(*)::int from workspaces where id = ${id}) as workspaces,
             (select count(*)::int from memories where workspace_id = ${id}) as memories`),
  ).toEqual({ workspaces: 0, memories: 0 });
});
