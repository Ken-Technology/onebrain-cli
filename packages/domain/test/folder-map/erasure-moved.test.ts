// From a second review (DEV-20545), kept as a regression test.
//
// clearCentroids (erasure/run.ts) clears the centroids of the map folders at or above the folder
// each erased memory is in NOW. A centroid was built from the folder the memory was in when the
// folder-profiles job last ran. A memory moved since (the filing run and the daily sweep move
// memories all day; the job runs every 6 hours) is cleared from the wrong folder: the folder it
// fed keeps its vector, and when the folder it is in now has no centroid, nothing is cleared and
// no folder-profiles run is queued either, so the vector stays until the next scheduled run.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { HELD_OUT_DIGITS, tendFolderProfiles } from '../../src/folder-map/profiles.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Embedder } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { type MapFolders, mapFolders } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
const TERM = 'Peregrine Waddesdon';
const local: Embedder = { modelId: 'fake', embed: async () => axisVector(10) };

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
});
afterAll(() => fx?.close());

const centroidOn = async (axis: number) =>
  Number(
    (
      await fx.sql`
        select 1 - (p.centroid <=> ${`[${axisVector(axis).join(',')}]`}::halfvec(1024)) as cosine
          from folder_profiles p join folder_map_entries e on e.id = p.entry_id
         where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folders.engineering}`
    )[0]?.cosine ?? 0,
  );

describe('rvE2-S1a: an erasure clears the centroid a moved memory fed', () => {
  it('leaves no vector of an erased memory in the centroid of the folder it was moved out of', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
      ],
    });
    for (let i = 0; i < 40; i += 1) {
      const { memory } = await remember(fx.ctx, fx.asAdmin, {
        text: `Engineering fact ${i} about retries.`,
        folder: 'engineering',
      });
      await fx.index({ kind: 'memory', id: memory.id }, axisVector(10));
    }
    let named: string | null = null;
    for (let i = 0; named === null && i < 40; i += 1) {
      const { memory } = await remember(fx.ctx, fx.asAdmin, {
        text: `${TERM} owns the on-call rota, take ${i}.`,
        folder: 'engineering',
      });
      await fx.index({ kind: 'memory', id: memory.id }, axisVector(700));
      if (!(HELD_OUT_DIGITS as readonly string[]).includes(memory.id.slice(-1))) named = memory.id;
    }
    expect(named).not.toBeNull();
    const deps = { db: fx.worker, keys: fx.keys, env: fx.ctx.env };
    await tendFolderProfiles(deps, local, { workspaceId: fx.kenso });
    expect(await centroidOn(700)).toBeGreaterThan(0.01);

    // A person files it elsewhere (sales is not on the map) before the next folder-profiles run.
    const moved = await moveMemories(fx.ctx, fx.asAdmin, { ids: [named as string], to: 'sales' });
    expect(moved.moved).toBe(1);

    const erasureId = randomUUID();
    const termEnc = await fx.admin.transaction(async (tx) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', erasureId, TERM)),
    );
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${erasureId}, ${fx.kenso}, ${fx.adminId}, 'name', ${termEnc})`);
    const sent: string[] = [];
    const queue = {
      send: async (...args: unknown[]) => {
        sent.push(String(args[0]));
        return null;
      },
    };
    await runErasure({ ...deps, queue }, { workspaceId: fx.kenso, erasureId });
    const [left] = await fx.sql`select count(*)::int as n from memories where id = ${named}`;
    expect(left?.n).toBe(0);

    // Before the fix engineering's centroid still carries the erased memory's vector, and no
    // folder-profiles run was asked for.
    expect({
      cosine: (await centroidOn(700)) < 0.01,
      queued: sent.includes('folder-profiles'),
    }).toEqual({
      cosine: true,
      queued: true,
    });
  });
});
