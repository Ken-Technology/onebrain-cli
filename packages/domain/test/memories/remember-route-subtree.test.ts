// From a review (DEV-20545), finding 2 (B2), kept as a regression test.
//
// The spec: the router never sends a memory into a similarity-off folder, such as finance, by
// similarity alone. The first version blocked by the entry's own flag only (folder_route: `not e.similarity
// as blocks`), while its profiles and tuning treat the whole subtree of a similarity-off folder as
// restricted. So a similarity-on entry under a similarity-off one is picked by similarity:
// - an admin maps finance/bills to route a repository and leaves similarity at its default
//   (true in the CLI's file loader and the domain); or
// - a mapped team folder is moved under a similarity-off folder after the tuning: the tuning is
//   not cleared by a folder move, only by a map save.
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from '../folder-map/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller;
let bills: string;
const vectors = new Map<string, number[]>();
let embedding: Ctx;
const BILLS = 40;

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  const [row] = await fx.sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    values (${fx.kenso}, ${folders.finance}, 'folder', 'bills', 'finance/bills',
            ${[folders.finance]}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
    returning id`;
  bills = row?.id as string;
  // The agents key edits finance (it files bills by repository), the landing folder and the
  // team folders.
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering, folders.sales, folders.finance],
    testCaller,
  );
  embedding = {
    ...fx.ctx,
    embed: async (text: string) => {
      const vector = vectors.get(text);
      if (!vector) throw new Error(`no vector set for: ${text}`);
      return { embedding: vector, modelId: 'fake' };
    },
  };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  vectors.clear();
  await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from folder_map_entries where workspace_id = ${fx.kenso}`;
});

const save = async (text: string, vector: number[]) => {
  vectors.set(text, vector);
  return (await remember(embedding, agent, { text })).memory;
};

describe('rvE2: nothing lands in or under a similarity-off folder by similarity', () => {
  it('does not pick a similarity-on entry that sits under a similarity-off one', async () => {
    const map = (bills: boolean) => ({
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
        { folder: 'finance', description: 'investors', repos: [], similarity: false },
        // Mapped for its repository; similarity left at what the CLI's loader defaults to.
        { folder: 'finance/bills', description: 'bills', repos: ['ledger'], similarity: bills },
      ],
    });
    // A map that says so is refused, with what to change.
    await expect(putFolderMap(fx.ctx, fx.asAdmin, map(true))).rejects.toThrow(
      'finance/bills is under finance, whose similarity is off',
    );
    await putFolderMap(fx.ctx, fx.asAdmin, map(false));
    // One saved before the check, or written around it: the router blocks it all the same.
    await fx.sql`
      update folder_map_entries set similarity = true
       where workspace_id = ${fx.kenso} and folder_node_id = ${bills}`;
    await setProfile(fx, folders.engineering, AXIS.engineering);
    await setProfile(fx, folders.finance, AXIS.finance);
    await setProfile(fx, bills, BILLS);
    await setTuned(fx, 0.6, 0.1);
    const memory = await save('The AWS invoice for November is 4,210 dollars.', axisVector(BILLS));
    // Expected: the landing folder, for the sweep's classifier. Before the fix: finance/bills.
    expect(memory.folder).toBe('inbox');
  });

  it('stops routing into a mapped folder that was moved under a similarity-off folder', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
        { folder: 'sales', description: 'pipeline', repos: [], similarity: true },
        { folder: 'finance', description: 'investors', repos: [], similarity: false },
      ],
    });
    await setProfile(fx, folders.engineering, AXIS.engineering);
    await setProfile(fx, folders.sales, AXIS.sales);
    await setProfile(fx, folders.finance, AXIS.finance);
    await setTuned(fx, 0.6, 0.1);
    // A person with manage moves sales under finance (as the tree's move does: path, parent,
    // ancestors). The map is not saved, so the tuning stays.
    await fx.sql`
      update nodes set parent_id = ${folders.finance}, ancestors = ${[folders.finance]}::uuid[],
                       path = 'finance/sales', name = 'sales'
       where id = ${folders.sales}`;
    try {
      const memory = await save('Deal desk approves discounts over 20%.', axisVector(AXIS.sales));
      // Before the fix: finance/sales, a restricted folder, by similarity alone.
      expect(memory.folder).toBe('inbox');
    } finally {
      await fx.sql`
        update nodes set parent_id = null, ancestors = '{}'::uuid[], path = 'sales', name = 'sales'
         where id = ${folders.sales}`;
    }
  });
});
