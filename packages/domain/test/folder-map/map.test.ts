import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFolderMap, putFolderMap, refreshFolderMap } from '../../src/folder-map/index.ts';
import type { FolderMapInput } from '../../src/folder-map/types.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { type MapFolders, mapFolders, workspaceAgent } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller;

const MAP: FolderMapInput = {
  landing: 'inbox',
  entries: [
    {
      folder: 'engineering',
      description: 'the platform: backend, frontend, infra',
      repos: ['acme-backend', 'acme-frontend'],
      similarity: true,
    },
    { folder: 'sales', description: 'pipeline, prospects, playbooks', repos: [], similarity: true },
    { folder: 'finance', description: 'investors, billing, bills', repos: [], similarity: false },
  ],
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering],
    testCaller,
  );
});
afterAll(() => fx?.close());

const refuses = async (input: FolderMapInput, message: RegExp) =>
  expect(putFolderMap(fx.ctx, fx.asAdmin, input)).rejects.toMatchObject({
    code: 'invalid_request',
    message: expect.stringMatching(message),
  });

describe('the folder map', () => {
  it('answers an empty map for a workspace that has none', async () => {
    expect(await getFolderMap(fx.ctx, fx.asA)).toMatchObject({
      landing: null,
      entries: [],
      tuning: { on: false, floor: null, margin: null, sample: 0 },
    });
  });

  it('lets an admin save a map and read it back, with similarity off until it is tuned', async () => {
    fx.sent.length = 0;
    const saved = await putFolderMap(fx.ctx, fx.asAdmin, MAP);
    expect(saved.landing).toBe('inbox');
    expect(saved.entries).toEqual([
      MAP.entries[0],
      { folder: 'finance', description: 'investors, billing, bills', repos: [], similarity: false },
      MAP.entries[1],
    ]);
    expect(saved.tuning).toMatchObject({ on: false, floor: null, margin: null });
    expect(saved.tuning.reason).toBe('not_tuned');
    // The save queued the profiles run for this workspace, with ids only.
    expect(fx.sent.filter((job) => job.name === 'folder-profiles').map((job) => job.data)).toEqual([
      { workspaceId: fx.kenso },
    ]);
    expect(await getFolderMap(fx.ctx, fx.asAdmin)).toEqual(saved);
  });

  it('keeps the similarity switch as it was when a save leaves it out, and starts a first map off', async () => {
    await fx.sql`delete from folder_maps where workspace_id = ${fx.kenso}`;
    const withoutSwitch = MAP; // names no switch
    // Off for every workspace's first map, whatever it holds: an admin turns it on.
    expect((await putFolderMap(fx.ctx, fx.asAdmin, withoutSwitch)).similarity).toBe(false);
    expect((await putFolderMap(fx.ctx, fx.asAdmin, { ...MAP, similarity: true })).similarity).toBe(
      true,
    );
    // A map file loaded again without the switch does not turn it off.
    expect((await putFolderMap(fx.ctx, fx.asAdmin, withoutSwitch)).similarity).toBe(true);
    expect((await putFolderMap(fx.ctx, fx.asAdmin, { ...MAP, similarity: false })).similarity).toBe(
      false,
    );
    expect((await putFolderMap(fx.ctx, fx.asAdmin, withoutSwitch)).similarity).toBe(false);
  });

  it('refuses an editor and an agent key', async () => {
    await expect(putFolderMap(fx.ctx, fx.asA, MAP)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(putFolderMap(fx.ctx, agent, MAP)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(refreshFolderMap(fx.ctx, fx.asA)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('shows a caller only the folders it may see', async () => {
    // finance is restricted: an editor and the agent have no grant on it.
    const forEditor = await getFolderMap(fx.ctx, fx.asA);
    expect(forEditor.entries.map((entry) => entry.folder)).toEqual(['engineering', 'sales']);
    expect(forEditor.landing).toBe('inbox');
    // The agent reads only what it holds a grant on: an agent can see where things go.
    const forAgent = await getFolderMap(fx.ctx, agent);
    expect(forAgent.entries.map((entry) => entry.folder)).toEqual(['engineering']);
    expect(forAgent.entries[0]?.repos).toEqual(['acme-backend', 'acme-frontend']);
  });

  it('shows a key limited to a path prefix only what is inside it', async () => {
    // An admin's key limited to engineering/: no other folder is named, the landing folder included.
    const limited = await getFolderMap(fx.ctx, { ...fx.asAdmin, pathPrefix: 'engineering' });
    expect(limited.entries.map((entry) => entry.folder)).toEqual(['engineering']);
    expect(limited.landing).toBeNull();
    // Limited to the landing folder: it is named, and no map folder is.
    const landing = await getFolderMap(fx.ctx, { ...fx.asAdmin, pathPrefix: 'inbox' });
    expect(landing.landing).toBe('inbox');
    expect(landing.entries).toEqual([]);
    // A prefix is whole path segments: `eng` does not reach engineering.
    const short = await getFolderMap(fx.ctx, { ...fx.asAdmin, pathPrefix: 'eng' });
    expect(short).toMatchObject({ landing: null, entries: [] });
  });

  it('refuses a map it cannot use', async () => {
    const entry = MAP.entries[0] as FolderMapInput['entries'][number];
    await refuses({ landing: 'nowhere', entries: [] }, /No folder at nowhere/);
    await refuses({ landing: 'me/inbox', entries: [] }, /shared folder/);
    await refuses({ landing: '', entries: [] }, /shared folder/);
    await refuses(
      { landing: 'inbox', entries: [{ ...entry, folder: 'missing' }] },
      /No folder at missing/,
    );
    await refuses({ landing: 'inbox', entries: [entry, entry] }, /in the map twice/);
    await refuses(
      {
        landing: 'inbox',
        entries: [entry, { ...(MAP.entries[1] as typeof entry), repos: ['acme-backend'] }],
      },
      /belongs to one folder/,
    );
    await refuses(
      { landing: 'inbox', entries: [{ ...entry, repos: ['Not A Repo'] }] },
      /a repository is its name/,
    );
    await refuses(
      { landing: 'inbox', entries: [{ ...entry, description: 'x'.repeat(301) }] },
      /one line of 1 to 300/,
    );
    await refuses(
      { landing: 'inbox', entries: [{ ...entry, description: 'two\nlines' }] },
      /one line/,
    );
    // A refused save changed nothing.
    expect((await getFolderMap(fx.ctx, fx.asAdmin)).entries).toHaveLength(3);
  });

  it('keeps the row of an entry that stays, and embeds its description again only when it changed', async () => {
    const before = await fx.sql`
      select id, folder_node_id, described_at from folder_map_entries
       where workspace_id = ${fx.kenso} order by folder_node_id`;
    await fx.sql`update folder_maps set floor = 0.6, margin = 0.1 where workspace_id = ${fx.kenso}`;
    const edited = await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { ...(MAP.entries[0] as FolderMapInput['entries'][number]), repos: ['acme-backend'] },
        {
          folder: 'finance',
          description: 'investors, fundraising, bills',
          repos: [],
          similarity: false,
        },
      ],
    });
    expect(edited.entries.map((entry) => entry.folder)).toEqual(['engineering', 'finance']);
    // Every save turns similarity off until the worker tuned the map as it is now.
    expect(edited.tuning).toMatchObject({ on: false, floor: null, reason: 'map_changed' });
    const after = await fx.sql`
      select id, folder_node_id, described_at from folder_map_entries
       where workspace_id = ${fx.kenso} order by folder_node_id`;
    const was = (nodeId: string) => before.find((row) => row.folder_node_id === nodeId);
    const now = (nodeId: string) => after.find((row) => row.folder_node_id === nodeId);
    expect(now(folders.sales)).toBeUndefined();
    expect(now(folders.engineering)?.id).toBe(was(folders.engineering)?.id);
    expect(now(folders.engineering)?.described_at).toEqual(was(folders.engineering)?.described_at);
    expect(now(folders.finance)?.id).toBe(was(folders.finance)?.id);
    expect(now(folders.finance)?.described_at > was(folders.finance)?.described_at).toBe(true);
    await putFolderMap(fx.ctx, fx.asAdmin, MAP);
  });

  it('stores each description encrypted and records counts only', async () => {
    const rows = await fx.sql`
      select encode(description_enc, 'escape') as stored from folder_map_entries
       where workspace_id = ${fx.kenso}`;
    for (const row of rows) expect(row.stored).not.toContain('pipeline');
    const events = await fx.sql`
      select action, detail from audit_events
       where workspace_id = ${fx.kenso} and action like 'folder_map.%' order by seq`;
    expect(events.map((event) => event.action)).toContain('folder_map.read');
    const put = events.filter((event) => event.action === 'folder_map.put').at(-1);
    expect(put?.detail).toEqual({
      landingId: folders.inbox,
      entries: 3,
      repos: 2,
      similarityOff: 1,
      // The switch test above left it off, and MAP names none.
      similarity: false,
    });
    expect(JSON.stringify(events)).not.toContain('pipeline');
  });

  it('queues a refresh for an admin, and none while a run of the workspace waits or runs', async () => {
    fx.sent.length = 0;
    expect(await refreshFolderMap(fx.ctx, fx.asAdmin)).toEqual({ queued: true });
    expect(fx.sent.map((job) => [job.name, job.data])).toEqual([
      ['folder-profiles', { workspaceId: fx.kenso }],
    ]);
    // A run of this workspace is running (pg-boss's own row, as the worker holds it): the refresh
    // queues nothing and says so. Another workspace's run does not count.
    fx.sent.length = 0;
    const running = async (key: string) =>
      (
        await fx.sql`
          insert into pgboss.job (name, data, state, singleton_key, policy)
          values ('folder-profiles', '{}'::jsonb, 'active', ${key}, 'short') returning id`
      )[0]?.id as string;
    const other = await running(fx.other);
    expect(await refreshFolderMap(fx.ctx, fx.asAdmin)).toEqual({ queued: true });
    const mine = await running(fx.kenso);
    try {
      expect(await refreshFolderMap(fx.ctx, fx.asAdmin)).toEqual({ queued: false });
      expect(fx.sent).toHaveLength(1);
    } finally {
      await fx.sql`delete from pgboss.job where id in (${mine}, ${other})`;
    }
    const events = await fx.sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'folder_map.refresh' order by seq desc limit 2`;
    expect(events.map((event) => event.detail)).toEqual([{ queued: false }, { queued: true }]);
  });

  it('stores a repository named null as that name, on a new entry and on one that stays', async () => {
    const sales = MAP.entries[1] as FolderMapInput['entries'][number];
    const stored = () => fx.sql`
      select e.repos, array_position(e.repos, null) is not null as has_null
        from folder_map_entries e
       where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folders.sales}`;
    // sales stays in the map: its row is updated.
    const input = (repos: string[]) => ({
      landing: 'inbox',
      entries: [MAP.entries[0], { ...sales, repos }] as FolderMapInput['entries'],
    });
    const saved = await putFolderMap(fx.ctx, fx.asAdmin, input(['null', 'none']));
    expect(saved.entries.find((entry) => entry.folder === 'sales')?.repos).toEqual([
      'none',
      'null',
    ]);
    expect(await stored()).toEqual([{ repos: ['none', 'null'], has_null: false }]);
    // Out of the map and in again: its row is inserted.
    await putFolderMap(fx.ctx, fx.asAdmin, { landing: 'inbox', entries: [] });
    await putFolderMap(fx.ctx, fx.asAdmin, input(['null']));
    expect(await stored()).toEqual([{ repos: ['null'], has_null: false }]);
  });
});
