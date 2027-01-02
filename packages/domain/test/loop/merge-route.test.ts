import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { folderMapStats, putFolderMap } from '../../src/folder-map/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from '../folder-map/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, recordingDb, setEmbedding } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller; // the workspace's agents key: writes sessions, inbox, engineering and sales
let narrow: Caller; // a key that writes sessions and inbox only
let capture: Caller; // a key that writes sessions only
let embedded: string[] = []; // every text the loop's embedder was asked for by the last merge
let merging = false; // whether learn is merging, past the extraction's own screen
let onMerge: ((text: string) => Promise<void>) | null = null; // runs as the merge embeds a text

const MAP = {
  landing: 'inbox',
  entries: [
    {
      folder: 'engineering',
      description: 'the platform',
      repos: ['acme-backend'],
      similarity: true,
    },
    { folder: 'sales', description: 'pipeline', repos: ['sales-kit'], similarity: true },
    { folder: 'finance', description: 'investors', repos: ['ledger'], similarity: false },
  ],
};

async function useMap(tuned: boolean): Promise<void> {
  await putFolderMap(fx.ctx, fx.asAdmin, MAP);
  for (const name of ['engineering', 'sales', 'finance'] as const) {
    await setProfile(fx, folders[name], AXIS[name]);
  }
  if (tuned) await setTuned(fx, 0.6, 0.1);
}

type Item = { text: string; quote: string; vector?: number[] };
/**
 * A session that says every item's quote, captured for `saver` in `folderId` (default: the capture
 * folder) from `repo`, extracted with the fake answering the items, then merged. The source's id.
 */
async function learn(
  items: Item[],
  from: {
    repo?: string | null;
    saver?: string | null;
    folderId?: string;
    prefix?: string | null;
  } = {},
  runs = 1,
): Promise<string> {
  for (const item of items) if (item.vector) fx.vectors.set(item.text, item.vector);
  const session = `user: news?\n${items.map((item) => `assistant: ${item.quote}.`).join('\n')}\n${Math.random()}`;
  const sourceId = await fx.addSource(session, { folderId: from.folderId ?? folders.sessions });
  const saver = from.saver === undefined ? agent.principalId : from.saver;
  await fx.sql`
    update source_items
       set repo = ${from.repo ?? null}, captured_by = ${saver},
           captured_prefix = ${from.prefix === undefined ? '' : from.prefix}
     where id = ${sourceId}`;
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: items.map(({ text, quote }) => ({ text, quote, kind: 'fact' })) } },
  ]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  embedded = []; // the extraction's own screen embeds each candidate (loop/screen.ts)
  merging = true;
  try {
    // The tick sends loop-merge again while candidates wait in the row.
    for (let run = 0; run < runs; run += 1) {
      await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    }
  } finally {
    merging = false;
  }
  const [row] = await fx.sql`select state from extractions where id = ${id}`;
  expect(row?.state).toBe('done');
  return sourceId;
}

/** The folder each memory that quotes `sourceId` lives in, by path, in the order they were merged. */
const placesOf = async (sourceId: string): Promise<string[]> =>
  (
    await fx.sql`
      select n.path from audit_events a
        join memories m on m.id = a.resource_id
        left join nodes n on n.id = m.folder_node_id
       where a.workspace_id = ${fx.kenso} and a.action = 'loop.merge'
         and a.detail->>'sourceId' = ${sourceId} order by a.seq`
  ).map((row) => row.path as string);
const memoriesOf = async (sourceId: string) =>
  (
    await fx.sql`
      select a.resource_id as id from audit_events a
       where a.workspace_id = ${fx.kenso} and a.action = 'loop.merge'
         and a.detail->>'sourceId' = ${sourceId} order by a.seq`
  ).map((row) => row.id as string);
const merges = async (sourceId: string) =>
  (
    await fx.sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'loop.merge'
         and detail->>'sourceId' = ${sourceId} order by seq`
  ).map((row) => row.detail as Record<string, unknown>);
/** The router's note of its own pick: the step and the folder, or none for a filed memory. */
const noted = async (memoryId: string) =>
  (await fx.sql`select route, folder_node_id from memory_routes where memory_id = ${memoryId}`).map(
    (row) => [row.route, row.folder_node_id],
  );
const inFolder = async (folderId: string) =>
  (
    await fx.sql`
      select count(*)::int as n from memories
       where workspace_id = ${fx.kenso} and folder_node_id = ${folderId}`
  )[0]?.n as number;

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.sessions, folders.inbox, folders.engineering, folders.sales],
    testCaller,
  );
  narrow = await workspaceAgent(fx, 'narrow', [folders.sessions, folders.inbox], testCaller);
  capture = await workspaceAgent(fx, 'capture-only', [folders.sessions], testCaller);
  const embedder = fx.deps.embedder;
  fx.deps.embedder = async (workspaceId) => {
    const real = await embedder(workspaceId);
    return {
      ...real,
      embed: async (text, kind) => {
        embedded.push(text);
        if (merging && onMerge) await onMerge(text);
        return real.embed(text, kind);
      },
    };
  };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  embedded = [];
  onMerge = null;
  fx.vectors.clear();
  await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from folder_map_entries where workspace_id = ${fx.kenso}`;
});

describe('the loop saves a captured session through the folder map', () => {
  it("files the memories of a mapped repository's session in its folder", async () => {
    await useMap(false);
    const sourceId = await learn(
      [
        { text: 'The gateway retries a 502 twice.', quote: 'the gateway retries a 502 twice' },
        {
          text: 'Deploys leave on the release train.',
          quote: 'deploys leave on the release train',
        },
      ],
      { repo: 'acme-backend' },
    );
    expect(await placesOf(sourceId)).toEqual(['engineering', 'engineering']);
    expect(await merges(sourceId)).toEqual([
      { decision: 'new', sourceId, route: 'repo', folderId: folders.engineering },
      { decision: 'new', sourceId, route: 'repo', folderId: folders.engineering },
    ]);
    // No content in the events, and each noted as the router's own pick, kept out of the tuning.
    expect(JSON.stringify(await merges(sourceId))).not.toContain('gateway');
    for (const id of await memoriesOf(sourceId)) {
      expect(await noted(id)).toEqual([['repo', folders.engineering]]);
    }
    // The source stays where it was captured: a routed save is a save, not a move.
    const [source] = await fx.sql`select folder_node_id from source_items where id = ${sourceId}`;
    expect(source?.folder_node_id).toBe(folders.sessions);
  });

  it('still saves a capture that names no repository: in the landing folder, or where it is with no map', async () => {
    await useMap(false);
    const landed = await learn([
      { text: 'The office closes at six.', quote: 'the office closes at six' },
    ]);
    expect(await placesOf(landed)).toEqual(['inbox']);
    expect(await merges(landed)).toEqual([
      { decision: 'new', sourceId: landed, route: 'landing', folderId: folders.inbox },
    ]);
    // A repository no folder is mapped to lands too.
    const unknown = await learn(
      [{ text: 'The printer is on floor two.', quote: 'the printer is on floor two' }],
      { repo: 'side-project' },
    );
    expect(await placesOf(unknown)).toEqual(['inbox']);

    await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
    const stays = await learn(
      [{ text: 'Lunch is at noon on Fridays.', quote: 'lunch is at noon on Fridays' }],
      { repo: 'acme-backend' },
    );
    expect(await placesOf(stays)).toEqual(['sessions']);
    expect(await merges(stays)).toEqual([{ decision: 'new', sourceId: stays }]);
  });

  it('routes only sessions in the capture folder, captured for one saver', async () => {
    await useMap(false);
    const elsewhere = await learn([{ text: 'Acme signs in May.', quote: 'Acme signs in May' }], {
      repo: 'acme-backend',
      folderId: fx.folderId,
    });
    expect(await placesOf(elsewhere)).toEqual(['clients/acme']);
    // Two people posted the same session: it is nobody's own, and stays where it is.
    const shared = await learn(
      [{ text: 'The standup moved to ten.', quote: 'the standup moved to ten' }],
      { repo: 'acme-backend', saver: null },
    );
    expect(await placesOf(shared)).toEqual(['sessions']);
    // The router took it and left it: its event says so, for the post-deploy count.
    expect(await merges(shared)).toEqual([
      {
        decision: 'new',
        sourceId: shared,
        route: 'stayed',
        why: 'unknown',
        folderId: folders.sessions,
      },
    ]);
  });

  it('never widens rights: an unwritable pick falls through to the landing folder, then to the capture folder', async () => {
    await useMap(false);
    const toLanding = await learn(
      [{ text: 'The cache is keyed by lockfile.', quote: 'the cache is keyed by lockfile' }],
      { repo: 'acme-backend', saver: narrow.principalId },
    );
    expect(await placesOf(toLanding)).toEqual(['inbox']);
    expect((await merges(toLanding))[0]).toMatchObject({ route: 'landing' });
    // A repository mapped to a restricted folder the agents key cannot write.
    const restricted = await learn(
      [{ text: 'The ledger closes monthly.', quote: 'the ledger closes monthly' }],
      { repo: 'ledger' },
    );
    expect(await placesOf(restricted)).toEqual(['inbox']);
    expect(await inFolder(folders.finance)).toBe(0);
    // A saver who may write neither: the memory stays with its source, as before the router.
    const stays = await learn(
      [{ text: 'The queue drains each minute.', quote: 'the queue drains each minute' }],
      { repo: 'acme-backend', saver: capture.principalId },
    );
    expect(await placesOf(stays)).toEqual(['sessions']);
    expect(await merges(stays)).toEqual([
      {
        decision: 'new',
        sourceId: stays,
        route: 'stayed',
        why: 'no_write',
        folderId: folders.sessions,
      },
    ]);
  });

  it('keeps the memories of a session inside the path prefix of the key that posted it', async () => {
    await useMap(true);
    // The database's clock: memory_routes.created_at is its now().
    const [clock] = await fx.sql`select clock_timestamp() as at`;
    const started = new Date(clock?.at as Date).toISOString();
    // A capture key limited to sessions/, of an admin who may write every folder: the repository's
    // folder and the landing folder are outside the key's reach, so the memory stays put.
    const byRepo = await learn(
      [{ text: 'The router reads one statement.', quote: 'the router reads one statement' }],
      { repo: 'acme-backend', saver: fx.adminId, prefix: 'sessions' },
    );
    expect(await placesOf(byRepo)).toEqual(['sessions']);
    expect(await merges(byRepo)).toEqual([
      {
        decision: 'new',
        sourceId: byRepo,
        route: 'stayed',
        why: 'prefix',
        folderId: folders.sessions,
      },
    ]);
    // The same by similarity.
    const bySimilarity = await learn(
      [
        {
          text: 'A prospect asked for a pilot.',
          quote: 'a prospect asked for a pilot',
          vector: axisVector(AXIS.sales, 0.2),
        },
      ],
      { saver: fx.adminId, prefix: 'sessions' },
    );
    expect(await placesOf(bySimilarity)).toEqual(['sessions']);
    // Noted as a stay, not a pick: the capture folder holds what is not filed anyway.
    for (const id of await memoriesOf(bySimilarity)) {
      expect(await noted(id)).toEqual([['stayed', folders.sessions]]);
    }
    // The same person with a key that has no prefix is routed.
    const open = await learn(
      [{ text: 'The worker drains on SIGTERM.', quote: 'the worker drains on SIGTERM' }],
      { repo: 'acme-backend', saver: fx.adminId },
    );
    expect(await placesOf(open)).toEqual(['engineering']);
    // An admin counts how the router took them, in one read; no one else may.
    expect(await folderMapStats(fx.ctx, fx.asAdmin, { since: started })).toEqual({
      since: started,
      routes: [
        { route: 'stayed', why: 'prefix', folder: 'sessions', memories: 2 },
        { route: 'repo', why: null, folder: 'engineering', memories: 1 },
      ],
    });
    expect(
      (await folderMapStats(fx.ctx, fx.asAdmin, { since: new Date().toISOString() })).routes,
    ).toEqual([]);
    await expect(folderMapStats(fx.ctx, fx.asA)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(folderMapStats(fx.ctx, agent)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      folderMapStats(fx.ctx, fx.asAdmin, { since: 'last tuesday' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('places each candidate by similarity once tuned, with the vector the merge already has', async () => {
    await useMap(true);
    const sourceId = await learn([
      {
        text: 'A lead replied to the third email.',
        quote: 'a lead replied to the third email',
        vector: axisVector(AXIS.sales, 0.2),
      },
      {
        text: 'The staging box has 64 cores.',
        quote: 'the staging box has 64 cores',
        vector: axisVector(AXIS.engineering, 0.2),
      },
      {
        text: 'The seed round closed in March.',
        quote: 'the seed round closed in March',
        vector: axisVector(AXIS.finance),
      },
      {
        text: 'The plant needs water on Mondays.',
        quote: 'the plant needs water on Mondays',
        vector: axisVector(800),
      },
    ]);
    expect(await placesOf(sourceId)).toEqual(['sales', 'engineering', 'inbox', 'inbox']);
    expect((await merges(sourceId)).map((detail) => detail.route)).toEqual([
      'similarity',
      'similarity',
      'landing',
      'landing',
    ]);
    const [sales, engineering, finance] = await memoriesOf(sourceId);
    expect(await noted(sales as string)).toEqual([['similarity', folders.sales]]);
    expect(await noted(engineering as string)).toEqual([['similarity', folders.engineering]]);
    expect(await noted(finance as string)).toEqual([['landing', folders.inbox]]);
    // One embedding per candidate: the router asked for none of its own.
    expect(embedded).toHaveLength(4);
    expect(await inFolder(folders.finance)).toBe(0);
  });

  it("lets the session's repository decide before similarity, with no embedding of a repeat", async () => {
    await useMap(true);
    const first = await learn(
      [
        {
          text: 'The sales kit ships weekly.',
          quote: 'the sales kit ships weekly',
          vector: axisVector(AXIS.engineering),
        },
      ],
      { repo: 'sales-kit' },
    );
    expect(await placesOf(first)).toEqual(['sales']);
    expect((await merges(first))[0]).toMatchObject({ route: 'repo', folderId: folders.sales });
    // The same statement from another session of that repository: a repeat in the folder picked.
    const again = await learn(
      [{ text: 'The sales kit ships weekly.', quote: 'the sales kit ships weekly' }],
      { repo: 'sales-kit' },
    );
    expect(await memoriesOf(again)).toEqual(await memoriesOf(first));
    expect(await merges(again)).toEqual([
      { decision: 'same', sourceId: again, route: 'repo', folderId: folders.sales },
    ]);
    expect(embedded).toEqual([]);
  });

  it('merges a repeat of a memory filed in a map folder there, with no twin in the landing folder', async () => {
    await useMap(true);
    const text = 'Deploys ship on the release train.';
    const filed = await remember(fx.ctx, fx.asAdmin, { text, folder: 'engineering' });
    await fx.index({ kind: 'memory', id: filed.memory.id }, axisVector(AXIS.engineering, 0.1));
    const before = {
      inbox: await inFolder(folders.inbox),
      sessions: await inFolder(folders.sessions),
      engineering: await inFolder(folders.engineering),
    };
    // The same words: placed by similarity, found by the dedupe key of the folder picked. It is
    // embedded once, to be placed.
    const same = await learn([
      {
        text,
        quote: 'deploys ship on the release train',
        vector: axisVector(AXIS.engineering, 0.1),
      },
    ]);
    expect(await memoriesOf(same)).toEqual([filed.memory.id]);
    expect(await merges(same)).toEqual([
      { decision: 'same', sourceId: same, route: 'similarity', folderId: folders.engineering },
    ]);
    expect(embedded).toEqual([text]);
    // Other words: the model is asked about the neighbour in the folder picked, and says same.
    fx.provider.script([]);
    const reworded = 'Deploys ship on the release train, every hour.';
    fx.vectors.set(reworded, axisVector(AXIS.engineering, 0.12));
    const sourceId = await fx.addSource(`assistant: deploys ship hourly.\n${Math.random()}`, {
      folderId: folders.sessions,
    });
    await fx.sql`
      update source_items set captured_by = ${agent.principalId}, captured_prefix = ''
       where id = ${sourceId}`;
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    fx.provider.script([
      { answer: { items: [{ text: reworded, quote: 'deploys ship hourly', kind: 'fact' }] } },
      { answer: { decision: 'same', memoryId: filed.memory.id } },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    embedded = [];
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(embedded).toEqual([reworded]);
    const after = await merges(sourceId);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ route: 'similarity', folderId: folders.engineering });
    expect(['same', 'corrects']).toContain(after[0]?.decision);
    expect(await inFolder(folders.inbox)).toBe(before.inbox);
    expect(await inFolder(folders.sessions)).toBe(before.sessions);
    // A merge places no new memory, so the tuning has nothing to leave out.
    expect(await noted(filed.memory.id)).toEqual([]);
  });

  it('drops a candidate a person forgot in the folder picked', async () => {
    await useMap(false);
    const text = 'The staging database is wiped nightly.';
    const { memory } = await remember(fx.ctx, fx.asAdmin, { text, folder: 'engineering' });
    await fx.index({ kind: 'memory', id: memory.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, axisVector(640));
    await forget(fx.ctx, fx.asAdmin, { id: memory.id, reason: 'Not true any more' });
    await fx.index({ kind: 'memory', id: memory.id });
    const before = await inFolder(folders.engineering);
    const sourceId = await learn(
      [{ text, quote: 'the staging database is wiped nightly', vector: axisVector(640) }],
      { repo: 'acme-backend' },
    );
    expect(await memoriesOf(sourceId)).toEqual([]);
    expect(await inFolder(folders.engineering)).toBe(before);
    const [drop] = await fx.sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'loop.merge.drop' and resource_id = ${sourceId}`;
    expect(drop?.detail).toMatchObject({ droppedForgotten: 1 });
  });
  it("reads a row's routes with the row: no statement of its own by repository, one per candidate by similarity", async () => {
    await useMap(true);
    const db = fx.deps.db;
    const recorded = recordingDb(db);
    const own = () =>
      recorded.statements.filter(
        (statement) =>
          statement.sql.includes('folder_route(') && !statement.sql.includes('from extractions'),
      ).length;
    const withRow = () =>
      recorded.statements.filter(
        (statement) =>
          statement.sql.includes('folder_route(') && statement.sql.includes('from extractions'),
      ).length;
    fx.deps.db = recorded.db;
    try {
      const byRepo = await learn(
        [
          { text: 'The gateway pools connections per tenant.', quote: 'pools per tenant' },
          { text: 'The gateway drains on deploy.', quote: 'drains on deploy' },
        ],
        { repo: 'acme-backend' },
      );
      expect(await placesOf(byRepo)).toEqual(['engineering', 'engineering']);
      expect(own()).toBe(0);
      expect(withRow()).toBeGreaterThan(0);
      recorded.statements.length = 0;
      const bySimilarity = await learn([
        {
          text: 'The scheduler runs every minute.',
          quote: 'every minute',
          vector: axisVector(AXIS.engineering, 0.1),
        },
        {
          text: 'Renewals are due in March.',
          quote: 'due in March',
          vector: axisVector(AXIS.sales, 0.1),
        },
      ]);
      expect(await placesOf(bySimilarity)).toEqual(['engineering', 'sales']);
      // Each candidate's own vector placed it, once: the apply asks nothing more.
      expect(own()).toBe(2);
    } finally {
      fx.deps.db = db;
    }
  });
  it('saves nothing where the map no longer places it, and places it again on the next merge', async () => {
    await useMap(true);
    const second = 'Quotas reset each January.';
    // Similarity goes off after the first candidate was placed by it, before the apply.
    onMerge = async (text) => {
      if (text !== second) return;
      onMerge = null;
      await fx.sql`update folder_maps set similarity = false where workspace_id = ${fx.kenso}`;
    };
    const sourceId = await learn(
      [
        {
          text: 'The cron fires at midnight.',
          quote: 'fires at midnight',
          vector: axisVector(AXIS.engineering, 0.1),
        },
        { text: second, quote: 'reset each January', vector: axisVector(AXIS.sales, 0.1) },
      ],
      {},
      2,
    );
    // The first merge applied nothing; the second placed both by the map as it is now.
    expect(await placesOf(sourceId)).toEqual(['inbox', 'inbox']);
  });
});
