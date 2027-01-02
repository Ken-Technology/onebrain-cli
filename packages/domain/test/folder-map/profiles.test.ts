import { type Caller, withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getFolderMap, putFolderMap } from '../../src/folder-map/index.ts';
import {
  PROFILE_MEMORIES,
  PROFILE_MIN_MEMORIES,
  tendFolderProfiles,
} from '../../src/folder-map/profiles.ts';
import { routeSave } from '../../src/folder-map/route.ts';
import { TUNE_HELD_OUT } from '../../src/folder-map/tune.ts';
import type { Embedder, WorkerDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  seedMemories,
  setProfile,
  workspaceAgent,
} from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller;
let deps: WorkerDeps;
let described: string[] = []; // every description the job embedded
let failing = false; // the embedder refuses
let failingFor: string | null = null; // the embedder refuses this one description
let payroll: string; // finance/payroll: under the similarity-off finance, not on the map
let research: string; // a filed folder the map does not hold
let inboxSub: string; // inbox/later: under the landing folder

// Each folder's description embeds to the folder's own axis.
const DESCRIPTIONS: Record<string, number> = {
  'the platform': AXIS.engineering,
  pipeline: AXIS.sales,
  investors: AXIS.finance,
  'not filed yet': 900,
  'the platform and its services': AXIS.engineering,
};
const local: Embedder = {
  modelId: 'fake',
  embed: async (text) => {
    if (failing || text === failingFor) throw new Error('down');
    described.push(text);
    return axisVector(DESCRIPTIONS[text] ?? 1000);
  },
};

// The admin's switch on: the job's tuning alone decides whether similarity routes.
const MAP = {
  landing: 'inbox',
  similarity: true,
  entries: [
    { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
    { folder: 'sales', description: 'pipeline', repos: [], similarity: true },
    { folder: 'finance', description: 'investors', repos: [], similarity: false },
  ],
};

const run = () => tendFolderProfiles(deps, local, { workspaceId: fx.kenso });
const profile = async (folderId: string) =>
  (
    await fx.sql`
      select p.model_id, p.memory_count, p.centroid is not null as has_centroid,
             p.description_vec is not null as has_description
        from folder_profiles p join folder_map_entries e on e.id = p.entry_id
       where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folderId}`
  )[0];
/** The cosine of a folder's centroid with one axis. */
const centroidOn = async (folderId: string, axis: number) =>
  Number(
    (
      await fx.sql`
        select 1 - (p.centroid <=> ${`[${axisVector(axis).join(',')}]`}::halfvec(1024)) as cosine
          from folder_profiles p join folder_map_entries e on e.id = p.entry_id
         where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folderId}`
    )[0]?.cosine,
  );
const many = (n: number, axis: number, tilt = 0) =>
  Array.from({ length: n }, () => axisVector(axis, tilt));
/**
 * Filed memories in engineering and sales that the profiles tell apart: 40 of each in the
 * profile, and 260 of each held out in each half, so a tuning reads 1,040 and routes 520 of each
 * half.
 */
async function seedFiled(tilt = 0.2): Promise<void> {
  for (const name of ['engineering', 'sales'] as const) {
    await seedMemories(fx, folders[name], many(40, AXIS[name], 0.2));
    for (const half of [0, 1] as const) {
      await seedMemories(fx, folders[name], many(260, AXIS[name], tilt), { heldOut: true, half });
    }
  }
}
const routed = (vector: number[]) =>
  withPrincipal(fx.ctx.db, agent, (tx) =>
    routeSave(tx, agent, { named: null, vector: { embedding: vector, modelId: 'fake' } }),
  );

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering, folders.sales],
    testCaller,
  );
  deps = { db: fx.worker, keys: fx.keys, env: fx.ctx.env };
  const folder = async (path: string, parent: string | null) => {
    const [row] = await fx.sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${fx.kenso}, ${parent}, 'folder', ${path.split('/').pop() as string}, ${path},
              ${parent ? [parent] : []}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
      returning id`;
    return row?.id as string;
  };
  payroll = await folder('finance/payroll', folders.finance);
  research = await folder('research', null);
  inboxSub = await folder('inbox/later', folders.inbox);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  described = [];
  failing = false;
  failingFor = null;
  await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from folder_map_entries where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from memories where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from chunks where workspace_id = ${fx.kenso}`;
});

describe('tendFolderProfiles', () => {
  it("builds a folder's profile from its description and the mean of its newest memories that are not held out", async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    // 30 filed memories on the engineering axis; held-out ones and ones the router placed itself
    // sit elsewhere, and must not move the centroid.
    await seedMemories(fx, folders.engineering, many(30, AXIS.engineering));
    await seedMemories(fx, folders.engineering, many(30, 500), { heldOut: true });
    const placed = await seedMemories(fx, folders.engineering, many(30, 600));
    for (const id of placed) {
      await fx.sql`
        insert into memory_routes (memory_id, workspace_id, folder_node_id, route)
        values (${id}, ${fx.kenso}, ${folders.engineering}, 'similarity')`;
    }
    // One below the minimum: no centroid.
    await seedMemories(fx, folders.sales, many(PROFILE_MIN_MEMORIES - 1, AXIS.sales));

    expect(await run()).toMatchObject({ workspaces: 1, described: 3, profiles: 1 });
    expect(described.sort()).toEqual(['investors', 'pipeline', 'the platform']);
    expect(await profile(folders.engineering)).toMatchObject({
      model_id: 'fake',
      memory_count: 30,
      has_centroid: true,
      has_description: true,
    });
    expect(await centroidOn(folders.engineering, AXIS.engineering)).toBeCloseTo(1, 3);
    expect(await profile(folders.sales)).toMatchObject({
      memory_count: PROFILE_MIN_MEMORIES - 1,
      has_centroid: false,
      has_description: true,
    });
    expect(await profile(folders.finance)).toMatchObject({ memory_count: 0, has_centroid: false });
  });

  it('takes the newest 200, and counts a memory the router placed once it was moved elsewhere', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    // 60 older memories on another axis, then 200 newer ones on the folder's own.
    await seedMemories(fx, folders.engineering, many(60, 700), { ageMinutes: 60 });
    await seedMemories(fx, folders.engineering, many(PROFILE_MEMORIES, AXIS.engineering));
    // A memory the router placed in engineering, which a person then moved to sales: filed there.
    const moved = await seedMemories(fx, folders.sales, many(25, AXIS.sales));
    for (const id of moved) {
      await fx.sql`
        insert into memory_routes (memory_id, workspace_id, folder_node_id, route)
        values (${id}, ${fx.kenso}, ${folders.engineering}, 'similarity')`;
    }
    await run();
    expect(await profile(folders.engineering)).toMatchObject({ memory_count: PROFILE_MEMORIES });
    expect(await centroidOn(folders.engineering, AXIS.engineering)).toBeCloseTo(1, 3);
    expect(await profile(folders.sales)).toMatchObject({ memory_count: 25, has_centroid: true });
  });

  it('gives the landing folder and the capture folder no centroid, and reads no memory of theirs', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        ...MAP.entries,
        { folder: 'inbox', description: 'not filed yet', repos: [], similarity: false },
        { folder: 'sessions', description: 'not filed yet', repos: [], similarity: false },
      ],
    });
    await seedMemories(fx, folders.inbox, many(40, AXIS.engineering));
    await seedMemories(fx, folders.sessions, many(40, AXIS.engineering));
    await run();
    expect(await profile(folders.inbox)).toMatchObject({ memory_count: 0, has_centroid: false });
    expect(await profile(folders.sessions)).toMatchObject({ memory_count: 0, has_centroid: false });
  });

  it('embeds a description once, again when it changes, and replaces a profile of another model', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await setProfile(fx, folders.sales, AXIS.finance, 'old-model');
    await run();
    expect(described).toHaveLength(3);
    expect(await profile(folders.sales)).toMatchObject({ model_id: 'fake', has_centroid: false });
    described = [];
    expect(await run()).toMatchObject({ described: 0 });
    expect(described).toEqual([]);
    await putFolderMap(fx.ctx, fx.asAdmin, {
      ...MAP,
      entries: MAP.entries.map((entry) =>
        entry.folder === 'engineering'
          ? { ...entry, description: 'the platform and its services' }
          : entry,
      ),
    });
    await run();
    expect(described).toEqual(['the platform and its services']);
  });

  it('keeps going when the embedder fails: the folder has no score until a later run', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    failing = true;
    expect(await run()).toMatchObject({ workspaces: 1, described: 0, profiles: 0, tuned: 0 });
    expect(await profile(folders.engineering)).toBeUndefined();
    failing = false;
    expect(await run()).toMatchObject({ described: 3 });
  });

  it('leaves similarity off under the minimum sample, and says so on the map', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: false,
      reason: 'not_tuned',
    });
    for (const name of ['engineering', 'sales'] as const) {
      await seedMemories(fx, folders[name], many(40, AXIS[name]));
      await seedMemories(fx, folders[name], many(100, AXIS[name]), { heldOut: true });
    }
    expect(await run()).toMatchObject({ profiles: 2, tuned: 0 });
    const { tuning, profilesAt } = await getFolderMap(fx.ctx, fx.asAdmin);
    expect(tuning).toMatchObject({
      on: false,
      floor: null,
      margin: null,
      precision: null,
      sample: 200,
      routed: 0,
      reason: 'sample_too_small',
    });
    expect(tuning.tunedAt).not.toBeNull();
    expect(profilesAt).not.toBeNull();
    // A save right on the engineering profile still lands.
    expect((await routed(axisVector(AXIS.engineering))).routed?.route).toBe('landing');
  });

  it('tunes on a large enough hold-out, records precision, coverage and sample size, and a save then routes by it', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await seedFiled(0.3);
    // Held-out memories that sit between the two folders: no point routes them right.
    const between = axisVector(AXIS.engineering).map(
      (x, i) => (x + (axisVector(AXIS.sales)[i] ?? 0)) / Math.SQRT2,
    );
    // Half of them filed in each folder: at a margin of 0 a tie goes to one folder (the smaller
    // id), which would be right for the 30 filed there and wrong for the other 30.
    for (const name of ['engineering', 'sales'] as const) {
      for (const half of [0, 1] as const) {
        await seedMemories(
          fx,
          folders[name],
          Array.from({ length: 30 }, () => between),
          { heldOut: true, half },
        );
      }
    }
    expect(await run()).toMatchObject({ workspaces: 1, profiles: 2, tuned: 1 });
    const { tuning } = await getFolderMap(fx.ctx, fx.asAdmin);
    // Measured on the measuring half alone: 520 routed of its 580.
    expect(tuning).toMatchObject({ on: true, sample: 1_160, routed: 520, reason: null });
    expect(tuning.precision).toBe(1);
    expect(tuning.coverage).toBeCloseTo(520 / 580, 5);
    expect(tuning.floor).toBeGreaterThan(0);
    expect((await routed(axisVector(AXIS.sales, 0.3))).routed).toMatchObject({
      path: 'sales',
      route: 'similarity',
    });
    expect((await routed(between)).routed?.route).toBe('landing');
    // An editor reads whether it passed, not the numbers: they say how much is filed where.
    expect((await getFolderMap(fx.ctx, fx.asA)).tuning).toMatchObject({
      on: true,
      passed: true,
      sample: 0,
      floor: null,
      folders: [],
    });
    // Saving the map again turns the step off until the next run.
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: false,
      floor: null,
      reason: 'map_changed',
    });
    expect((await routed(axisVector(AXIS.sales, 0.3))).routed?.route).toBe('landing');
  });

  it('reads the newest held-out memories of every filed folder, on the map or not, and none of the landing or capture folder', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await seedFiled();
    // Not filed yet: in the landing folder and the capture folder, and under them.
    for (const folder of [folders.inbox, folders.sessions, inboxSub]) {
      await seedMemories(fx, folder, many(50, AXIS.engineering), { heldOut: true });
    }
    // Filed in a folder the map does not hold: routed to engineering, wrongly, like a save would be.
    // 5 in each half keep what goes to engineering over the bar (260 of 265); 10 would not.
    await seedMemories(fx, research, many(5, AXIS.engineering), { heldOut: true, half: 0 });
    await seedMemories(fx, research, many(5, AXIS.engineering), { heldOut: true, half: 1 });
    await run();
    const { tuning } = await getFolderMap(fx.ctx, fx.asAdmin);
    expect(tuning).toMatchObject({ on: true, sample: 1_050, routed: 525 });
    expect(tuning.precision).toBeCloseTo(520 / 525, 5);
    expect(tuning.folders.find((f) => f.folder === 'engineering')).toMatchObject({
      pickable: true,
      routedHere: 265,
      rightHere: 260,
    });
    // Only the newest TUNE_HELD_OUT are read.
    await seedMemories(fx, folders.engineering, many(TUNE_HELD_OUT, AXIS.engineering), {
      heldOut: true,
      ageMinutes: 600,
    });
    await run();
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning.sample).toBe(TUNE_HELD_OUT);
  });

  it('never tunes on when a held-out memory of a similarity-off folder would be routed', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await seedFiled();
    // Finance has no memories of its own in the profile, and its held-out ones read as engineering.
    await seedMemories(fx, folders.finance, many(10, AXIS.engineering), { heldOut: true });
    expect(await run()).toMatchObject({ tuned: 0 });
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: false,
      floor: null,
      reason: 'restricted_routed',
      sample: 1_050,
    });
  });

  it("builds a similarity-off folder's centroid from the folders under it too, and counts their memories as its own", async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await seedFiled();
    // finance/payroll is not on the map: its memories make up finance's centroid, which then
    // blocks what looks like them.
    await seedMemories(fx, payroll, many(30, AXIS.finance + 1));
    await run();
    expect(await profile(folders.finance)).toMatchObject({ memory_count: 30, has_centroid: true });
    expect(await centroidOn(folders.finance, AXIS.finance + 1)).toBeCloseTo(1, 3);
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({ on: true });
    // A held-out memory of finance/payroll that would be routed is a restricted one routed.
    await seedMemories(fx, payroll, many(2, AXIS.engineering), { heldOut: true });
    await run();
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: false,
      reason: 'restricted_routed',
    });
  });

  it('tunes nothing while a similarity-off folder has no profile, and a save lands meanwhile', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await seedFiled(0.3);
    // The hold-out would tune on, but finance's description cannot be embedded.
    failingFor = 'investors';
    expect(await run()).toMatchObject({ described: 2, tuned: 0 });
    expect(await profile(folders.finance)).toBeUndefined();
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: false,
      floor: null,
      margin: null,
      reason: 'restricted_unprofiled',
      sample: 1_040,
    });
    expect((await routed(axisVector(AXIS.sales, 0.3))).routed?.route).toBe('landing');

    // A floor and a margin set all the same (an older tuning): the unprofiled folder blocks
    // every pick at the save, so nothing is routed by similarity.
    await fx.sql`
      update folder_maps set floor = 0.3, margin = 0, tuned_model_id = 'fake'
       where workspace_id = ${fx.kenso}`;
    expect((await routed(axisVector(AXIS.sales, 0.3))).routed?.route).toBe('landing');

    // The embedder answers again: the next run profiles finance and tunes on.
    failingFor = null;
    expect(await run()).toMatchObject({ described: 1, tuned: 1 });
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).tuning).toMatchObject({
      on: true,
      reason: null,
    });
    expect((await routed(axisVector(AXIS.sales, 0.3))).routed).toMatchObject({
      route: 'similarity',
      path: 'sales',
    });
  });

  it('writes nothing for a workspace with no map, and walks every workspace that has one', async () => {
    expect(await run()).toEqual({ workspaces: 0, described: 0, profiles: 0, tuned: 0 });
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect(await tendFolderProfiles(deps, local)).toMatchObject({ workspaces: 1, described: 3 });
  });
});
