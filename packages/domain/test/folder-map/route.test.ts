import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { routeLoopSave, routeSave } from '../../src/folder-map/route.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller; // a workspace agent that writes inbox, engineering and sales
let narrow: Caller; // one that writes only inbox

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

const vec = (axis: number, tilt = 0) => ({ embedding: axisVector(axis, tilt), modelId: 'fake' });
const named = (who: Caller, folderId: string | null, vector: ReturnType<typeof vec> | null) =>
  withPrincipal(fx.ctx.db, who, (tx) => routeSave(tx, who, { named: folderId, vector }));
const captured = (input: {
  repo?: string | null;
  saver?: string | null;
  from?: string | null;
  prefix?: string | null;
  vector?: number[] | null;
}) =>
  withLoop(fx.deps.db, fx.kenso, (tx) =>
    routeLoopSave(tx, {
      sourceFolderId: input.from === undefined ? folders.sessions : input.from,
      repo: input.repo ?? null,
      saver: input.saver === undefined ? agent.principalId : input.saver,
      prefix: input.prefix === undefined ? '' : input.prefix,
      vector: input.vector ? { vector: input.vector, modelId: 'fake' } : null,
    }),
  );

/** The map as saved, every folder profiled on its own axis, and similarity tuned on. */
async function tunedMap(): Promise<void> {
  await putFolderMap(fx.ctx, fx.asAdmin, MAP);
  await setProfile(fx, folders.engineering, AXIS.engineering);
  await setProfile(fx, folders.sales, AXIS.sales);
  await setProfile(fx, folders.finance, AXIS.finance);
  await setTuned(fx, 0.6, 0.1);
}

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering, folders.sales, folders.sessions],
    testCaller,
  );
  // It captures into sessions too: everyone who reads a folder the router may pick for a session
  // must read the session (may_feed), and a reader of inbox who could not read sessions would
  // keep every session's memories in sessions.
  narrow = await workspaceAgent(fx, 'narrow', [folders.inbox, folders.sessions], testCaller);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
  await fx.sql`delete from folder_map_entries where workspace_id = ${fx.kenso}`;
});

describe('routeSave', () => {
  it('answers no map for a workspace that has none', async () => {
    expect(await named(agent, null, vec(AXIS.engineering))).toEqual({ map: false, routed: null });
  });

  it('goes to the landing folder while similarity is not tuned', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    await setProfile(fx, folders.engineering, AXIS.engineering);
    expect(await named(agent, null, vec(AXIS.engineering))).toEqual({
      map: true,
      routed: { folderId: folders.inbox, path: 'inbox', route: 'landing' },
    });
  });

  it('picks the folder a vector is near, once tuned', async () => {
    await tunedMap();
    expect((await named(agent, null, vec(AXIS.engineering))).routed).toEqual({
      folderId: folders.engineering,
      path: 'engineering',
      route: 'similarity',
    });
    expect((await named(agent, folders.inbox, vec(AXIS.sales, 0.3))).routed?.path).toBe('sales');
    // Near nothing, and with no vector: the landing folder.
    expect((await named(agent, null, vec(500))).routed?.route).toBe('landing');
    expect((await named(agent, null, null)).routed?.route).toBe('landing');
  });

  it('does not place a save that names another folder than the landing folder', async () => {
    await tunedMap();
    expect(await named(agent, folders.engineering, vec(AXIS.sales))).toEqual({
      map: false,
      routed: null,
    });
  });

  it('sends a finance-like memory to the landing folder, best or within the margin', async () => {
    await tunedMap();
    // Best: right on the finance profile.
    expect((await named(fx.asAdmin, null, vec(AXIS.finance))).routed?.route).toBe('landing');
    // Within the margin: halfway between engineering and finance, both score 0.707.
    const between = axisVector(AXIS.engineering).map(
      (x, i) => (x + (axisVector(AXIS.finance)[i] ?? 0)) / Math.SQRT2,
    );
    const mixed = { embedding: between, modelId: 'fake' };
    expect((await named(fx.asAdmin, null, mixed)).routed?.route).toBe('landing');
    // The block holds for a caller who cannot even see the finance folder.
    expect((await named(fx.asA, null, mixed)).routed?.route).toBe('landing');
    expect((await named(agent, null, mixed)).routed?.route).toBe('landing');
    // Never into finance by similarity, even for the admin who may write it.
    expect((await named(fx.asAdmin, null, vec(AXIS.finance))).routed?.path).toBe('inbox');
  });

  it('falls through to the landing folder when the caller cannot write the pick', async () => {
    await tunedMap();
    expect((await named(narrow, null, vec(AXIS.engineering))).routed).toEqual({
      folderId: folders.inbox,
      path: 'inbox',
      route: 'landing',
    });
  });

  it('keeps a key inside its path prefix, and answers no folder when the landing folder is outside it', async () => {
    await tunedMap();
    const inbox = { ...agent, pathPrefix: 'inbox' };
    expect((await named(inbox, null, vec(AXIS.engineering))).routed?.route).toBe('landing');
    const sales = { ...agent, pathPrefix: 'sales' };
    expect((await named(sales, null, vec(AXIS.sales))).routed?.path).toBe('sales');
    expect(await named(sales, null, vec(AXIS.engineering))).toEqual({ map: true, routed: null });
  });

  it("does not route by another model's tuning or profiles", async () => {
    await tunedMap();
    const other = { embedding: axisVector(AXIS.engineering), modelId: 'other-model' };
    expect((await named(agent, null, other)).routed?.route).toBe('landing');
    await setTuned(fx, 0.6, 0.1, 'other-model');
    expect((await named(agent, null, vec(AXIS.engineering))).routed?.route).toBe('landing');
  });

  it('honours the switch an admin turns off', async () => {
    await tunedMap();
    await fx.sql`update folder_maps set similarity = false where workspace_id = ${fx.kenso}`;
    expect((await named(agent, null, vec(AXIS.engineering))).routed?.route).toBe('landing');
  });

  it('never picks a deleted folder, and a deleted landing folder turns routing off', async () => {
    await tunedMap();
    await fx.sql`update nodes set deleted_at = now() where id = ${folders.engineering}`;
    expect((await named(agent, null, vec(AXIS.engineering))).routed?.route).toBe('landing');
    await fx.sql`update nodes set deleted_at = null where id = ${folders.engineering}`;
    await fx.sql`update nodes set deleted_at = now() where id = ${folders.inbox}`;
    expect(await named(agent, null, vec(AXIS.engineering))).toEqual({ map: false, routed: null });
    await fx.sql`update nodes set deleted_at = null where id = ${folders.inbox}`;
  });

  it('never scores the capture folder or the landing folder', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        ...MAP.entries,
        { folder: 'sessions', description: 'raw sessions', repos: [], similarity: false },
        { folder: 'inbox', description: 'not filed yet', repos: [], similarity: false },
      ],
    });
    for (const name of ['engineering', 'sales', 'finance'] as const) {
      await setProfile(fx, folders[name], AXIS[name]);
    }
    // Both sit right on the engineering axis and have similarity off: they would block it.
    await setProfile(fx, folders.sessions, AXIS.engineering);
    await setProfile(fx, folders.inbox, AXIS.engineering);
    await setTuned(fx, 0.6, 0.1);
    expect((await named(agent, null, vec(AXIS.engineering))).routed?.path).toBe('engineering');
  });
});

describe('routeLoopSave', () => {
  it("picks the folder of the session's repository, with no vector", async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect(await captured({ repo: 'acme-backend' })).toEqual({
      folderId: folders.engineering,
      path: 'engineering',
      route: 'repo',
    });
    // A repository nothing maps, and no repository: the landing folder while similarity is off.
    expect((await captured({ repo: 'unknown' }))?.valueOf()).toMatchObject({ route: 'landing' });
    expect(await captured({})).toMatchObject({ route: 'landing', path: 'inbox' });
  });

  it('asks for the vector only when similarity is on and the repository picked nothing', async () => {
    await tunedMap();
    expect(await captured({ repo: 'acme-backend' })).toMatchObject({ route: 'repo' });
    expect(await captured({})).toBe('needs-vector');
    expect(await captured({ vector: axisVector(AXIS.sales) })).toMatchObject({
      route: 'similarity',
      path: 'sales',
    });
    expect(await captured({ vector: axisVector(AXIS.finance) })).toMatchObject({
      route: 'landing',
    });
  });

  it('does not route a source outside the capture folder, or one with no saver', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect(await captured({ repo: 'acme-backend', from: fx.folderId })).toBeNull();
    expect(await captured({ repo: 'acme-backend', from: null })).toBeNull();
    // Two people posted it: the router takes it and leaves it where it is.
    expect(await captured({ repo: 'acme-backend', saver: null })).toEqual({ stayed: 'unknown' });
  });

  it('never picks a folder someone reads who cannot read the session', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    // reader reads engineering and not sessions: a session's memories filed in engineering would
    // reach it. The pick falls through to the landing folder, which it does not read.
    const reader = await workspaceAgent(fx, 'reader', [folders.engineering], testCaller);
    try {
      expect(await captured({ repo: 'acme-backend' })).toMatchObject({ route: 'landing' });
      await fx.sql`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
        values (${fx.kenso}, ${folders.inbox}, 'principal', ${reader.principalId}, 'view', ${fx.adminId})`;
      expect(await captured({ repo: 'acme-backend' })).toEqual({ stayed: 'readers' });
    } finally {
      await fx.sql`delete from grants where grantee_id = ${reader.principalId}`;
    }
    expect(await captured({ repo: 'acme-backend' })).toMatchObject({ route: 'repo' });
  });

  it('falls through when the saver cannot write the pick, and stays put when not even the landing folder', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    // narrow writes only the landing folder.
    expect(await captured({ repo: 'acme-backend', saver: narrow.principalId })).toMatchObject({
      route: 'landing',
    });
    // A repository mapped to the restricted folder: the agents key may not write it.
    expect(await captured({ repo: 'ledger' })).toMatchObject({ route: 'landing' });
    expect(await captured({ repo: 'ledger', saver: fx.adminId })).toMatchObject({
      route: 'repo',
      path: 'finance',
    });
    // An editor writes every open folder by role; a stranger to the workspace writes none.
    expect(await captured({ repo: 'acme-backend', saver: fx.a })).toMatchObject({ route: 'repo' });
    const [stranger] = await fx.sql`
      insert into principals (kind, display_name, email) values ('user', 'x', 'x@test') returning id`;
    expect(await captured({ repo: 'acme-backend', saver: stranger?.id })).toEqual({
      stayed: 'no_write',
    });
  });

  it("holds the path prefix of the key that posted the session, as remember holds its caller's", async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    const admin = { saver: fx.adminId, repo: 'acme-backend' };
    // A key limited to sessions/: neither the repository's folder nor the landing folder is
    // inside it, so the memory stays where its source is, whatever the person may write.
    expect(await captured({ ...admin, prefix: 'sessions' })).toEqual({ stayed: 'prefix' });
    // Limited to the landing folder: a pick outside it falls through to it.
    expect(await captured({ ...admin, prefix: 'inbox' })).toMatchObject({
      route: 'landing',
      path: 'inbox',
    });
    // Limited to the repository's folder: the pick stands.
    expect(await captured({ ...admin, prefix: 'engineering' })).toMatchObject({
      route: 'repo',
      path: 'engineering',
    });
    // A prefix is whole path segments: `eng` does not reach engineering.
    expect(await captured({ ...admin, prefix: 'eng' })).toEqual({ stayed: 'prefix' });

    // The same for a pick by similarity.
    await tunedMap();
    const sales = { saver: fx.adminId, vector: axisVector(AXIS.sales) };
    expect(await captured({ ...sales, prefix: 'sales' })).toMatchObject({
      route: 'similarity',
      path: 'sales',
    });
    expect(await captured({ ...sales, prefix: 'inbox' })).toMatchObject({ route: 'landing' });
    expect(await captured({ ...sales, prefix: 'sessions' })).toEqual({ stayed: 'prefix' });
    expect(await captured({ ...sales, prefix: 'engineering' })).toEqual({ stayed: 'prefix' });
    // A source stored before the router has no prefix recorded: unknown, so it stays.
    expect(await captured({ ...admin, prefix: null })).toEqual({ stayed: 'unknown' });
  });
});
