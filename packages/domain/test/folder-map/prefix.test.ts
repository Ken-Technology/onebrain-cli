// From a second review (DEV-20545), a nit, kept as a regression test.
//
// readFolderMap (get.ts) shows a key limited to a path prefix only the map's entries inside it,
// "as every other read of that key". Two admin reads did not, before they were fixed:
// GET folder-map's tuning.folders named every routable map folder, and GET folder-map/stats
// (folder_map_stats) every folder the router took a memory to.
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { folderMapStats, getFolderMap, putFolderMap } from '../../src/folder-map/index.ts';
import { remember } from '../../src/memories/remember.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { type MapFolders, mapFolders, workspaceAgent } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller;

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering],
    testCaller,
  );
});
afterAll(() => fx?.close());

describe('rvE2-prefix: an admin key limited to a path prefix reads the map inside it only', () => {
  it('leaves folders outside the prefix out of tuning.folders and the stats', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
        { folder: 'sales', description: 'pipeline', repos: [], similarity: true },
      ],
    });
    await fx.sql`
      update folder_maps set tune_folders = ${JSON.stringify(
        [folders.engineering, folders.sales].map((folderId) => ({
          folderId,
          held: 60,
          pickable: true,
          routedHere: 0,
          rightHere: 0,
          routedAway: 0,
        })),
      )}::jsonb where workspace_id = ${fx.kenso}`;
    // The router takes one save to the landing folder.
    const { memory } = await remember(fx.ctx, agent, { text: 'The office closes at six.' });
    expect(memory.folder).toBe('inbox');

    const scoped: Caller = { ...fx.asAdmin, pathPrefix: 'engineering' };
    const map = await getFolderMap(fx.ctx, scoped);
    expect(map.entries.map((e) => e.folder)).toEqual(['engineering']);
    const stats = await folderMapStats(fx.ctx, scoped);
    // Before the fix: tuning.folders also names sales, and the stats name inbox.
    expect({
      tuning: map.tuning.folders.map((f) => f.folder),
      stats: stats.routes.map((r) => r.folder),
    }).toEqual({ tuning: ['engineering'], stats: [] });
  });
});
