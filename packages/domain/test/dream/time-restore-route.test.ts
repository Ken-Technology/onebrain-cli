// DEV-20545, from its third review: a restore gives the folder map's mark back.
//
// The dream time step's rewrite of a memory the router placed takes its mark (memory_routes,
// memory_route_carry), so the rewrite stays out of the profiles and the hold-out. A restore of the
// old memory (restore.ts, task 200) brings it back live where the router put it and retires the
// rewrite. Unless the mark comes back with it (memory_route_restore), the folder-profiles job
// (profiles.ts notRouted) reads the router's own pick as a filed memory: into its folder's
// centroid, and into the hold-out the tuning measures precision on.
import { type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let run: DreamRun;

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  const { id } = await fx.one<{ id: string }>(sql`
    insert into dream_runs (workspace_id, folder_node_id, state)
    values (${fx.kenso}, ${fx.folderId}, 'running') returning id`);
  run = { id, workspaceId: fx.kenso, folderNodeId: fx.folderId, ownerPrincipalId: null };
});
afterAll(() => fx?.close());

const setDay = (day: string) => {
  fx.clock.now = new Date(`${day}T10:00:00Z`);
};
const mark = (id: string) =>
  fx.admin.execute(sql`
    insert into memory_routes (memory_id, workspace_id, folder_node_id, route)
    values (${id}, ${fx.kenso}, ${fx.folderId}, 'repo')`);
const markedOn = async (id: string) =>
  (
    await fx.admin.execute<{ memory_id: string }>(sql`
      select memory_id from memory_routes where workspace_id = ${fx.kenso} and memory_id = ${id}`)
  ).length === 1;
const giveBack = (id: string) => (tx: Tx) =>
  tx.execute(sql`select memory_route_restore(${id}::uuid)`);

describe('the router mark after a restore of a rewritten memory', () => {
  it('keeps a restored router-placed memory out of the tuning, as before its rewrite', async () => {
    setDay('2025-11-10');
    const id = await addMemory(fx, 'The Acme launch is planned for Monday 17 Nov 2025.');
    await mark(id); // the router placed it here by repository
    setDay('2025-11-20');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme launch was planned for 17 Nov 2025.',
        },
      },
    ]);
    expect(await rewriteTimeBound(fx.deps, run)).toBe(1);
    const { id: rewrite } = await fx.one<{ id: string }>(
      sql`select id from memories where supersedes_id = ${id}`,
    );
    expect(await markedOn(rewrite)).toBe(true); // memory_route_carry moved it

    // A person restores the plan: it is live again where the router put it, the rewrite retired.
    await restoreMemory(fx.ctx, fx.asA, id);
    const back = await fx.one<{ status: string; folder_node_id: string }>(
      sql`select status, folder_node_id from memories where id = ${id}`,
    );
    expect(back).toEqual({ status: 'unreviewed', folder_node_id: fx.folderId });

    // profiles.ts notRouted: a live memory with no mark in its folder is read as filed.
    const [marked] = await fx.admin.execute<{ routed: boolean }>(sql`
      select exists (select 1 from memory_routes r
                      where r.workspace_id = m.workspace_id and r.memory_id = m.id
                        and r.folder_node_id = m.folder_node_id) as routed
        from memories m where m.id = ${id}`);
    expect(marked?.routed).toBe(true);
    // Moved, not copied: the stats count the save once.
    expect(await markedOn(rewrite)).toBe(false);
  });

  it('takes a mark back only from a retired rewrite of the memory, and only for the API role', async () => {
    setDay('2025-12-01');
    const live = await addMemory(fx, 'The Beta review is on Friday.');
    const retired = await addMemory(fx, 'The Gamma review was on Monday.');
    await mark(retired);
    await fx.admin.execute(sql`
      update memories set status = 'retired', valid_to = now() where id = ${retired}`);
    // `retired` is no rewrite of `live`: its mark stays where it is.
    await withPrincipal(fx.ctx.db, fx.asA, giveBack(live));
    expect(await markedOn(retired)).toBe(true);
    expect(await markedOn(live)).toBe(false);
    // Only the API role, which restores, may call it.
    const loopCall = withLoop(fx.deps.db, fx.kenso, giveBack(live)).then(
      () => 'ok',
      (error: { cause?: { code?: string } }) => error.cause?.code,
    );
    expect(await loopCall).toBe('42501');
  });
});
