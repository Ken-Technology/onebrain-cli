// From a review (DEV-20545), finding 5 (S1), kept as a regression test.
//
// The erasure deletes every memory that holds the term, with its chunks and vectors, and
// drops a map line's profile when it masks the line "so no vector of the old text is kept". A
// folder's centroid is the mean of its newest memories' vectors; nothing clears or rebuilds it
// when the erasure deletes one of them, so a vector made from the erased memory stays in
// folder_profiles until the next folder-profiles run (every 6 hours, or never while the job
// fails or the map is saved in between) and keeps steering the router.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { HELD_OUT_DIGITS, tendFolderProfiles } from '../../src/folder-map/profiles.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Embedder } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { type MapFolders, mapFolders } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
const TERM = 'Zebulon Quarrington';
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

describe('rvE5: an erasure leaves no vector of an erased memory in a folder profile', () => {
  it('drops or rebuilds the centroid of a folder whose memory the erasure deleted', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
      ],
    });
    // 40 filed memories on axis 10, and memories that name the person, on axis 700, until one is
    // not held out (so the centroid reads it).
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

    // The erasure, as requestErasure leaves it and the worker runs it.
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
        sent.push(`${args[0]} ${JSON.stringify(args[1])}`);
        return null;
      },
    };
    await runErasure({ ...deps, queue }, { workspaceId: fx.kenso, erasureId });
    const [left] = await fx.sql`select count(*)::int as n from memories where id = ${named}`;
    expect(left?.n).toBe(0);

    // Before the fix the centroid still carries the erased memories' vectors.
    expect(await centroidOn(700)).toBeLessThan(0.01);
    // Cleared, and the folder-profiles job queued to build it again from what is left.
    expect(sent).toContain(`folder-profiles ${JSON.stringify({ workspaceId: fx.kenso })}`);
    await tendFolderProfiles(deps, local, { workspaceId: fx.kenso });
    expect(await centroidOn(10)).toBeGreaterThan(0.99);
    expect(await centroidOn(700)).toBeLessThan(0.01);
  });
});
