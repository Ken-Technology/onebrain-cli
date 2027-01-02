// From a review (DEV-20545), findings 1 (B1), 4 (S3) and 6 (S4), kept as regression tests.
//
// 1. The loop's router files a session's memories wherever whom it was captured for may write,
//    with no look at who reads the capture folder. With a restricted capture folder, a mapped
//    repository's session lands in an open folder: a member who could never read the session can
//    now read what was learned from it (and its quote, memory_evidence follows the memory). The
//    loop's own rule for everything else it writes from a memory is may_feed (73-readers-of.sql):
//    every reader of the target already reads the origin.
// 4. A memory the router itself placed by repository is not told apart from a filed one: it goes
//    into the folder's centroid and into the tuning's hold-out (before the fix only similarity
//    picks were kept out, in similarity_routes; now every pick is noted, in memory_routes). Its
//    check of memory_routes is the re-review's adapted copy.
import type { Caller } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { tendFolderProfiles } from '../../src/folder-map/profiles.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import type { Embedder } from '../../src/types.ts';
import { type MapFolders, mapFolders, workspaceAgent } from '../folder-map/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let saver: Caller;

const MAP = {
  landing: 'inbox',
  entries: [
    {
      folder: 'engineering',
      description: 'the platform',
      repos: ['acme-backend'],
      similarity: true,
    },
  ],
};

/** `prefix`: the captured_prefix the source gets, '' (a key with none) unless given. */
async function learn(
  items: { text: string; quote: string }[],
  repo: string,
  prefix: string | null = '',
): Promise<string> {
  const session = `user: news?\n${items.map((item) => `assistant: ${item.quote}.`).join('\n')}\n${Math.random()}`;
  const sourceId = await fx.addSource(session, { folderId: folders.sessions });
  await fx.sql`
    update source_items set repo = ${repo}, captured_by = ${saver.principalId},
                            captured_prefix = ${prefix}
     where id = ${sourceId}`;
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: items.map(({ text, quote }) => ({ text, quote, kind: 'fact' })) } },
  ]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  for (let run = 0; run < 3; run += 1) {
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  }
  return sourceId;
}

const memoriesOf = async (sourceId: string) =>
  (
    await fx.sql`
      select m.id, n.path from memories m left join nodes n on n.id = m.folder_node_id
       where m.workspace_id = ${fx.kenso} and m.source_item_id = ${sourceId}`
  ).map((row) => ({ id: row.id as string, path: row.path as string }));

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  saver = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.sessions, folders.inbox, folders.engineering],
    testCaller,
  );
});
afterAll(() => fx?.close());
beforeEach(async () => {
  fx.vectors.clear();
  await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from folder_map_entries where workspace_id = ${fx.kenso}`;
});

describe('rvE1: the loop never files a session where someone reads it who could not read the session', () => {
  it('keeps a restricted capture folder restricted: no open folder gets what a session there taught', async () => {
    await fx.sql`update nodes set access = 'restricted' where id = ${folders.sessions}`;
    try {
      await putFolderMap(fx.ctx, fx.asAdmin, MAP);
      const sourceId = await learn(
        [
          {
            text: 'The payroll export runs on the 25th.',
            quote: 'the payroll export runs on the 25th',
          },
        ],
        'acme-backend',
      );
      const saved = await memoriesOf(sourceId);
      expect(saved).toHaveLength(1);
      const memoryId = saved[0]?.id as string;
      // b@test, an editor with no grant on the restricted sessions folder, never read the session.
      const sees = (table: 'source_items' | 'memories', id: string) =>
        withPrincipal(
          fx.ctx.db,
          fx.asB,
          async (tx) =>
            (
              await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from ${sql.identifier(table)} where id = ${id}`)
            )[0]?.n,
        );
      expect(await sees('source_items', sourceId)).toBe(0);
      // ...and must not read what the loop learned from it. Before the fix the memory is filed in
      // the open engineering folder by the repository and b reads it.
      expect(await sees('memories', memoryId)).toBe(0);
      expect(saved[0]?.path).not.toBe('engineering');
      // It stays in the capture folder, and its event says why, for the post-deploy count.
      expect(saved[0]?.path).toBe('sessions');
      const [event] = await fx.sql`
        select detail from audit_events
         where workspace_id = ${fx.kenso} and action = 'loop.merge' and resource_id = ${memoryId}`;
      expect(event?.detail).toMatchObject({ route: 'stayed', why: 'readers' });
    } finally {
      await fx.sql`update nodes set access = 'open' where id = ${folders.sessions}`;
    }
  });
});

describe('rvE4: what the router placed by repository is not a filed memory', () => {
  it('keeps a repository-routed memory out of the centroid and the hold-out', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    const items = Array.from({ length: 8 }, (_, i) => ({
      text: `Repo fact number ${i} about the gateway.`,
      quote: `repo fact number ${i} about the gateway`,
    }));
    const sourceId = await learn(items, 'acme-backend');
    const saved = await memoriesOf(sourceId);
    expect(saved.length).toBe(8);
    expect(saved.every((m) => m.path === 'engineering')).toBe(true);
    // Each noted as the router's own repository pick (the reviewer's adapted rvE4).
    const [noted] = await fx.sql`
      select count(*)::int as n from memory_routes
       where workspace_id = ${fx.kenso} and route = 'repo'
         and memory_id = any (${saved.map((m) => m.id)}::uuid[])`;
    expect(noted?.n).toBe(8);
    // The chunk job, as the worker runs it after the merge: each memory gets its vector.
    for (const m of saved) await fx.index({ kind: 'memory', id: m.id }, axisVector(10));
    const local: Embedder = { modelId: 'fake', embed: async () => axisVector(10) };
    await tendFolderProfiles({ db: fx.worker, keys: fx.keys, env: fx.ctx.env }, local, {
      workspaceId: fx.kenso,
    });
    const [profile] = await fx.sql`
      select p.memory_count from folder_profiles p join folder_map_entries e on e.id = p.entry_id
       where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folders.engineering}`;
    const [map] =
      await fx.sql`select tune_sample from folder_maps where workspace_id = ${fx.kenso}`;
    // Every one of the eight is either in engineering's centroid or in the hold-out. Expected: none.
    expect(Number(profile?.memory_count ?? 0) + Number(map?.tune_sample ?? 0)).toBe(0);
  });
});

describe('rvE6: a session stored before captured_prefix existed', () => {
  it('is not filed outside the capture folder: the prefix of the key that posted it is unknown', async () => {
    // A session in the extraction backlog at deploy: posted by a key limited to `sessions` (the
    // only prefix that may post into the capture folder), stored before the column, so its
    // captured_prefix is NULL, which the first version read as "no prefix".
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    const sourceId = await learn(
      [
        {
          text: 'The backlog item was posted by a sessions key.',
          quote: 'the backlog item was posted by a sessions key',
        },
      ],
      'acme-backend',
      null,
    );
    const saved = await memoriesOf(sourceId);
    // Before the fix: engineering, a folder that key could never write.
    expect(saved.map((m) => m.path)).toEqual(['sessions']);
    const [event] = await fx.sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'loop.merge'
         and resource_id = ${saved[0]?.id ?? null}`;
    expect(event?.detail).toMatchObject({ route: 'stayed', why: 'unknown' });
  });
});
