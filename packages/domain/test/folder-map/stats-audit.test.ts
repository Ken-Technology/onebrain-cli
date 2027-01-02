// From a second review (DEV-20545), kept as a regression test.
//
// The rule: a domain function that serves a caller starts with requireScope, and records one
// audit event as the last statement of its transaction. folderMapStats (GET folder-map/stats,
// `onebrain admin folder-map stats`) records none: an admin's read of how much is filed where
// leaves no trace, while GET folder-map records folder_map.read.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { folderMapStats, putFolderMap } from '../../src/folder-map/index.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { mapFolders } from './helpers.ts';

let fx: LoopFixture;

beforeAll(async () => {
  fx = await loopFixture();
  await mapFolders(fx);
});
afterAll(() => fx?.close());

const events = async () =>
  Number(
    (
      await fx.sql`
        select count(*)::int as n from audit_events
         where workspace_id = ${fx.kenso} and actor_principal_id = ${fx.adminId}`
    )[0]?.n ?? 0,
  );

describe('rvE2-stats: GET folder-map/stats records one audit event', () => {
  it('adds one event for an admin who reads the stats', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
      ],
    });
    const before = await events();
    await folderMapStats(fx.ctx, fx.asAdmin);
    // Before the fix: 0.
    expect((await events()) - before).toBe(1);
  });
});
