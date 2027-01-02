import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx, RememberInput } from '../../src/types.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from '../folder-map/helpers.ts';
import { testCaller } from '../helpers.ts';
import {
  axisVector,
  type LoopFixture,
  loopFixture,
  recordingDb,
  setEmbedding,
} from '../loop/helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller; // the workspace's agents key: writes inbox, engineering and sales
let narrow: Caller; // a workspace agent that writes only inbox
let personal: Caller; // an agent of a@test
const vectors = new Map<string, number[]>(); // the vector each saved text embeds to
let embedded = 0; // how often the embedder was asked
let embedding: Ctx;

const MAP = {
  landing: 'inbox',
  entries: [
    {
      folder: 'engineering',
      description: 'the platform',
      repos: ['acme-backend'],
      similarity: true,
    },
    { folder: 'sales', description: 'pipeline', repos: [], similarity: true },
    { folder: 'finance', description: 'investors', repos: [], similarity: false },
  ],
};

/** The map saved, each folder profiled on its own axis, and similarity tuned on unless told not. */
async function useMap(tuned = true): Promise<void> {
  await putFolderMap(fx.ctx, fx.asAdmin, MAP);
  for (const name of ['engineering', 'sales', 'finance'] as const) {
    await setProfile(fx, folders[name], AXIS[name]);
  }
  if (tuned) await setTuned(fx, 0.6, 0.1);
}

async function save(
  who: Caller,
  text: string,
  vector: number[],
  input: Partial<RememberInput> = {},
) {
  vectors.set(text, vector);
  return remember(embedding, who, { text, ...input });
}
/** What remember answers: the error's code, or the folder the memory went to. */
async function outcome(
  who: Caller,
  text: string,
  vector: number[],
  input: Partial<RememberInput> = {},
): Promise<string> {
  try {
    return (await save(who, text, vector, input)).memory.folder ?? 'private';
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return error.code;
  }
}
const inFolder = async (folderId: string) =>
  (
    await fx.sql`
      select count(*)::int as n from memories
       where workspace_id = ${fx.kenso} and folder_node_id = ${folderId}`
  )[0]?.n as number;
const audit = async (action: string, memoryId: string) =>
  (
    await fx.sql`
      select detail from audit_events where action = ${action} and resource_id = ${memoryId}
       order by created_at desc limit 1`
  )[0]?.detail as Record<string, unknown>;
/** The router's note of its own pick: the step and the folder, or none for a filed memory. */
const noted = async (memoryId: string) =>
  (await fx.sql`select route, folder_node_id from memory_routes where memory_id = ${memoryId}`).map(
    (row) => [row.route, row.folder_node_id],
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
  narrow = await workspaceAgent(fx, 'narrow', [folders.inbox], testCaller);
  const [own] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  personal = testCaller({
    principalId: own?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
  embedding = {
    ...fx.ctx,
    embed: async (text: string) => {
      embedded += 1;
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

describe('remember with a folder map', () => {
  it("routes a workspace agent's save that names no folder, by similarity, and says how", async () => {
    await useMap();
    const before = embedded;
    const saved = await save(
      agent,
      'The API gateway retries a 502 twice.',
      axisVector(AXIS.engineering, 0.2),
    );
    expect(saved.created).toBe(true);
    expect(saved.memory).toMatchObject({ folder: 'engineering', routed: 'similarity' });
    // The save's own vector routed it: one embedding call, as before the router.
    expect(embedded - before).toBe(1);
    expect(await audit('memory.create', saved.memory.id)).toMatchObject({
      route: 'similarity',
      folderId: folders.engineering,
    });
    // No content in the event.
    expect(JSON.stringify(await audit('memory.create', saved.memory.id))).not.toContain('gateway');
    expect(await noted(saved.memory.id)).toEqual([['similarity', folders.engineering]]);
  });

  it('routes a save that names the landing folder, for an agent and for a person', async () => {
    await useMap();
    const byAgent = await save(
      agent,
      'Outbound replies are read within a day.',
      axisVector(AXIS.sales),
      {
        folder: 'inbox',
      },
    );
    expect(byAgent.memory).toMatchObject({ folder: 'sales', routed: 'similarity' });
    const byPerson = await save(
      fx.asA,
      'The sales deck lives in the shared drive.',
      axisVector(AXIS.sales, 0.1),
      {
        folder: 'inbox/',
      },
    );
    expect(byPerson.memory).toMatchObject({ folder: 'sales', routed: 'similarity' });
  });

  it('lands a save near nothing in the landing folder, noted as a landing pick', async () => {
    await useMap();
    const saved = await save(agent, 'The office plant needs water on Mondays.', axisVector(700));
    expect(saved.memory).toMatchObject({ folder: 'inbox', routed: 'landing' });
    expect(await audit('memory.create', saved.memory.id)).toMatchObject({
      route: 'landing',
      folderId: folders.inbox,
    });
    expect(await noted(saved.memory.id)).toEqual([['landing', folders.inbox]]);
  });

  it('never overrides a folder other than the landing folder', async () => {
    await useMap();
    const saved = await save(agent, 'The deploy train leaves hourly.', axisVector(AXIS.sales), {
      folder: 'engineering',
    });
    expect(saved.memory.folder).toBe('engineering');
    expect(saved.memory.routed).toBeUndefined();
    expect(await audit('memory.create', saved.memory.id)).not.toHaveProperty('route');
  });

  it('never routes an import, which a person aimed at a folder in bulk', async () => {
    await useMap();
    const imported = await save(
      agent,
      'Imported: the gateway runs on two nodes.',
      axisVector(AXIS.engineering),
      {
        folder: 'inbox',
        source: { kind: 'import', ref: 'kb-1' },
      },
    );
    expect(imported.memory.folder).toBe('inbox');
    expect(imported.memory.routed).toBeUndefined();
    expect(await audit('memory.create', imported.memory.id)).not.toHaveProperty('route');
    expect(await noted(imported.memory.id)).toEqual([]);
    // With no folder it is refused as before the router: a workspace agent has no private place.
    expect(
      await outcome(agent, 'Imported: no folder named.', axisVector(AXIS.engineering), {
        source: { kind: 'import', ref: 'kb-2' },
      }),
    ).toBe('invalid_request');
  });

  it('never routes a private save', async () => {
    await useMap();
    const filed = await inFolder(folders.engineering);
    // A person's save, and their agent's, with no folder stays private.
    const own = await save(
      fx.asA,
      'I review pull requests after lunch.',
      axisVector(AXIS.engineering),
    );
    expect(own.memory.folder).toBeNull();
    expect(own.memory.routed).toBeUndefined();
    const agents = await save(
      personal,
      'My person prefers short stand-ups.',
      axisVector(AXIS.engineering),
    );
    expect(agents.memory.folder).toBeNull();
    // Said to be private, and under me/.
    const said = await save(fx.asA, 'I keep my notes in one file.', axisVector(AXIS.engineering), {
      visibility: 'private',
    });
    expect(said.memory.folder).toBeNull();
    expect(await inFolder(folders.engineering)).toBe(filed);
    for (const memory of [own.memory, agents.memory, said.memory]) {
      expect(await noted(memory.id)).toEqual([]);
    }
    // A workspace agent has no private place: saying private is refused as before, not routed.
    expect(
      await outcome(agent, 'The agent keeps a private note.', axisVector(AXIS.engineering), {
        visibility: 'private',
      }),
    ).toBe('invalid_request');
  });

  it("routes a person's shared save that names no folder", async () => {
    await useMap();
    const saved = await save(
      fx.asA,
      'Staging mirrors production nightly.',
      axisVector(AXIS.engineering),
      {
        visibility: 'workspace',
      },
    );
    expect(saved.memory).toMatchObject({ folder: 'engineering', routed: 'similarity' });
  });

  it('falls through to the landing folder when the caller cannot write the pick', async () => {
    await useMap();
    const filed = await inFolder(folders.engineering);
    const saved = await save(
      narrow,
      'The build cache is keyed by lockfile.',
      axisVector(AXIS.engineering),
    );
    expect(saved.memory).toMatchObject({ folder: 'inbox', routed: 'landing' });
    expect(await inFolder(folders.engineering)).toBe(filed);
  });

  it('refuses a save whose caller can write neither a pick nor the landing folder', async () => {
    await useMap();
    const none = await workspaceAgent(fx, 'no-grants', [], testCaller);
    expect(
      await outcome(none, 'The queue drains every minute.', axisVector(AXIS.engineering)),
    ).toBe('forbidden');
    // A key held to a path prefix the landing folder is outside of, with nothing picked.
    const held = { ...agent, pathPrefix: 'sales' };
    expect(await outcome(held, 'The cron box restarts on Sundays.', axisVector(700))).toBe(
      'forbidden',
    );
    expect(await outcome(held, 'A lead replied to the third email.', axisVector(AXIS.sales))).toBe(
      'sales',
    );
  });

  it('keeps similarity off until it is tuned', async () => {
    await useMap(false);
    const saved = await save(agent, 'The build host has 64 cores.', axisVector(AXIS.engineering));
    expect(saved.memory).toMatchObject({ folder: 'inbox', routed: 'landing' });
    expect(await noted(saved.memory.id)).toEqual([['landing', folders.inbox]]);
  });

  it('lands a finance-like memory, best or within the margin of the best', async () => {
    await useMap();
    const best = await save(
      fx.asAdmin,
      'The seed round closed at two million.',
      axisVector(AXIS.finance),
      {
        folder: 'inbox',
      },
    );
    expect(best.memory).toMatchObject({ folder: 'inbox', routed: 'landing' });
    const between = axisVector(AXIS.engineering).map(
      (x, i) => (x + (axisVector(AXIS.finance)[i] ?? 0)) / Math.SQRT2,
    );
    const near = await save(agent, 'The cloud bill doubled after the migration.', between);
    expect(near.memory).toMatchObject({ folder: 'inbox', routed: 'landing' });
    expect(await inFolder(folders.finance)).toBe(0);
  });

  it('merges a repeat of a memory filed in a map folder there, with no twin in the landing folder', async () => {
    await useMap();
    vectors.set('Deploys ship on the release train.', axisVector(AXIS.engineering, 0.1));
    const filed = await remember(embedding, fx.asAdmin, {
      text: 'Deploys ship on the release train.',
      folder: 'engineering',
    });
    await fx.index({ kind: 'memory', id: filed.memory.id }, axisVector(AXIS.engineering, 0.1));
    const landed = await inFolder(folders.inbox);
    const filedCount = await inFolder(folders.engineering);

    // The same words: the exact key finds it in the folder picked.
    const same = await save(
      agent,
      'Deploys ship on the release train.',
      axisVector(AXIS.engineering, 0.1),
    );
    expect(same).toMatchObject({
      created: false,
      memory: { id: filed.memory.id, routed: 'similarity' },
    });
    // Other words: dedupe by vector runs in the folder picked.
    const reworded = await save(
      agent,
      'A deploy ships with the release train.',
      axisVector(AXIS.engineering, 0.15),
    );
    expect(reworded).toMatchObject({
      created: false,
      merged: true,
      memory: { id: filed.memory.id, folder: 'engineering', routed: 'similarity' },
    });
    expect(await audit('memory.merge', filed.memory.id)).toMatchObject({
      route: 'similarity',
      folderId: folders.engineering,
    });
    expect(await inFolder(folders.inbox)).toBe(landed);
    expect(await inFolder(folders.engineering)).toBe(filedCount);
    // A merge is not a memory the router placed.
    expect(await noted(filed.memory.id)).toEqual([]);
  });

  it('checks what was forgotten in the folder picked', async () => {
    await useMap();
    const text = 'The staging database is wiped every night.';
    vectors.set(text, axisVector(AXIS.engineering, 0.05));
    const { memory } = await remember(embedding, agent, { text, folder: 'engineering' });
    await fx.index({ kind: 'memory', id: memory.id });
    await setEmbedding(
      fx.sql,
      fx.kenso,
      { kind: 'memory', id: memory.id },
      axisVector(AXIS.engineering, 0.05),
    );
    await forget(fx.ctx, agent, { id: memory.id, reason: 'Not true any more' });
    await fx.index({ kind: 'memory', id: memory.id });
    const landed = await inFolder(folders.inbox);
    expect(await outcome(agent, text, axisVector(AXIS.engineering, 0.05))).toBe('forgotten');
    expect(
      await outcome(agent, text, axisVector(AXIS.engineering, 0.05), { folder: 'inbox' }),
    ).toBe('forgotten');
    expect(await inFolder(folders.inbox)).toBe(landed);
  });

  it('saves as before in a workspace with no map', async () => {
    expect(await outcome(agent, 'The agent names no folder.', axisVector(AXIS.engineering))).toBe(
      'invalid_request',
    );
    expect(
      await outcome(fx.asA, 'A shared memory with no folder.', axisVector(AXIS.engineering), {
        visibility: 'workspace',
      }),
    ).toBe('invalid_request');
    const saved = await save(
      agent,
      'The inbox is a folder like any other.',
      axisVector(AXIS.engineering),
      {
        folder: 'inbox',
      },
    );
    expect(saved.memory.folder).toBe('inbox');
    expect(saved.memory.routed).toBeUndefined();
    expect(await audit('memory.create', saved.memory.id)).not.toHaveProperty('route');
  });
  it('adds one statement to a routed save, and none to a private one', async () => {
    await useMap();
    const recorded = recordingDb(embedding.db);
    const using: Ctx = { ...embedding, db: recorded.db };
    const routes = () =>
      recorded.statements.filter((statement) => statement.sql.includes('folder_route(')).length;
    const text = 'Renewals close in the last week of the quarter.';
    vectors.set(text, axisVector(AXIS.sales, 0.1));
    const routed = await remember(using, agent, { text });
    expect(routed.memory).toMatchObject({ folder: 'sales', routed: 'similarity' });
    expect(routes()).toBe(1);
    const mine = 'I like the renewals dashboard.';
    vectors.set(mine, axisVector(AXIS.sales, 0.2));
    expect((await remember(using, fx.asA, { text: mine })).memory.folder).toBeNull();
    expect(routes()).toBe(1);
  });
});
