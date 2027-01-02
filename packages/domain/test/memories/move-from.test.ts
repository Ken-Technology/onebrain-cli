// DEV-20542: `from` on POST memories/move and POST memories/archive (memories/move.ts,
// memories/archive.ts). A bulk filing plans for days from an export, then sends each call with the
// folder its memories were exported from: a memory that is no longer live and directly there (a
// person moved or archived it meanwhile, or it has no folder) is skipped as `elsewhere` and left
// as it is. On the loop fixture with the loop off: an admin and the editors a@test and b@test;
// inbox and team are open, vault is restricted with an edit grant for a@test.
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let inbox: string;
let team: string;
let vault: string;
let asViewer: Caller; // reads the open folders, writes none
let n = 0;

const folder = async (name: string, access: 'open' | 'restricted') =>
  (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', ${name}, ${name}, '{}'::uuid[], ${fx.adminId}, 'workspace', ${access}, 'direct')
      returning id`)
  ).id;

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  inbox = await folder('inbox', 'open');
  team = await folder('team', 'open');
  vault = await folder('vault', 'restricted');
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${vault}, 'principal', ${fx.a}, 'edit')`);
  const viewer = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${viewer.id}, 'viewer')`);
  asViewer = { ...fx.asA, principalId: viewer.id, actsAs: viewer.id, role: 'viewer' };
}, 120_000);
afterAll(() => fx?.close());

const words = (about: string) => `${about} number ${++n} was settled on a Thursday`;
const save = async (caller: Caller, text: string, to?: string) =>
  (await remember(fx.ctx, caller, { text, ...(to ? { folder: to } : {}) })).memory.id;
const move = (caller: Caller, ids: string[], to: string, from?: string) =>
  moveMemories(fx.ctx, caller, { ids, to, ...(from === undefined ? {} : { from }) });
const archive = (caller: Caller, ids: string[], from?: string) =>
  archiveMemories(fx.ctx, caller, { ids, ...(from === undefined ? {} : { from }) });
const place = (id: string) =>
  fx.one<{ folder_node_id: string | null; status: string }>(sql`
    select folder_node_id, status from memories where id = ${id}`);
const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return { code, message };
  }
  throw new Error('It did not fail');
};

/**
 * Holds the memory's row while `run` reads it without a lock, then changes it with `change` (a
 * move or an archive, as those routes write it) once `run` waits for a lock in this test's own
 * database, and answers what `run` answered.
 */
async function overtaken<T>(id: string, change: string, run: () => Promise<T>): Promise<T> {
  let holding = () => {};
  const held = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let go = () => {};
  const released = new Promise<void>((resolve) => {
    go = resolve;
  });
  const other = fx.admin.transaction(async (tx) => {
    await tx.execute(sql`select id from memories where id = ${id} for update`);
    holding();
    await released;
    await tx.execute(sql.raw(change));
  });
  await held;
  const ran = run();
  ran.catch(() => {});
  for (let tries = 0; tries < 400; tries++) {
    const [waiting] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
    if ((waiting?.n ?? 0) > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  go();
  await other;
  return ran;
}

/** Another call's move of the memory to `to`: its folder and its key there, as moveMemories writes them. */
const movedTo = async (id: string, text: string, to: string) => {
  const key = await fx.admin.transaction((tx) =>
    dedupeKey(tx, fx.ctx, fx.kenso, memoryScope(to, null), text),
  );
  return `update memories set folder_node_id = '${to}', owner_principal_id = null,
                 dedupe_key = '${key}' where id = '${id}'`;
};
const archivedIn = (id: string) =>
  `update memories set status = 'archived', archived_at = now(), prior_status = status
    where id = '${id}'`;

describe('a move with from', () => {
  it('moves only what is live and directly in from; the rest is skipped as elsewhere', async () => {
    const here = await save(fx.asA, words('Still in the inbox'), 'inbox');
    const filed = await save(fx.asA, words('Filed by hand'), 'inbox');
    await move(fx.asAdmin, [filed], 'vault');
    const archived = await save(fx.asA, words('Archived by hand'), 'inbox');
    await archive(fx.asB, [archived]);
    const mine = await save(fx.asA, words('Private to a'));
    const there = await save(fx.asA, words('Already in team'), 'team');
    expect(await move(fx.asA, [here, filed, archived, mine, there], 'team', 'inbox')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [
        { id: filed, reason: 'elsewhere' },
        { id: archived, reason: 'elsewhere' },
        { id: mine, reason: 'elsewhere' },
        { id: there, reason: 'elsewhere' },
      ],
    });
    expect(await place(here)).toEqual({ folder_node_id: team, status: 'unreviewed' });
    expect(await place(filed)).toEqual({ folder_node_id: vault, status: 'unreviewed' });
    expect(await place(archived)).toEqual({ folder_node_id: inbox, status: 'archived' });
    expect(await place(mine)).toEqual({ folder_node_id: null, status: 'unreviewed' });
    // Without from, nothing changes: the archived one moves, as it always has.
    expect(await move(fx.asA, [archived], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it('lets not_found and forbidden win over elsewhere', async () => {
    const hidden = await save(fx.asAdmin, words('Hidden from b'), 'vault');
    const readOnly = await save(fx.asA, words('Read only for the viewer'), 'inbox');
    expect(await move(fx.asB, [hidden], 'team', 'inbox')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: hidden, reason: 'not_found' }],
    });
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${team}, 'principal', ${asViewer.principalId}, 'edit')`);
    try {
      expect(await move(asViewer, [readOnly], 'team', 'vault')).toEqual({
        moved: 0,
        merged: 0,
        skipped: [{ id: readOnly, reason: 'forbidden' }],
      });
    } finally {
      await fx.admin.execute(
        sql`delete from grants where node_id = ${team} and grantee_id = ${asViewer.principalId}`,
      );
    }
  });

  it('answers a from that does not exist and one the caller cannot read the same way', async () => {
    const one = await save(fx.asA, words('In the inbox for b'), 'inbox');
    const hidden = await save(fx.asAdmin, words('In the vault, hidden from b'), 'vault');
    const unreadable = await move(fx.asB, [one, hidden], 'team', 'vault');
    const missing = await move(fx.asB, [one, hidden], 'team', 'nowhere/at/all');
    expect(unreadable).toEqual({
      moved: 0,
      merged: 0,
      skipped: [
        { id: one, reason: 'elsewhere' },
        { id: hidden, reason: 'not_found' },
      ],
    });
    expect(missing).toEqual(unreadable);
    expect((await place(one)).folder_node_id).toBe(inbox);
    expect(await failure(move(fx.asA, [one], 'team', '/'))).toEqual({
      code: 'invalid_request',
      message: 'from is a folder path',
    });
  });

  it('skips as elsewhere a memory another call moves while this one waits for its row', async () => {
    const text = words('Moved while the plan waited');
    const id = await save(fx.asA, text, 'inbox');
    const answer = await overtaken(id, await movedTo(id, text, vault), () =>
      move(fx.asA, [id], 'team', 'inbox'),
    );
    expect(answer).toEqual({ moved: 0, merged: 0, skipped: [{ id, reason: 'elsewhere' }] });
    expect((await place(id)).folder_node_id).toBe(vault);
  });

  it('skips as elsewhere a memory archived where it is while this one waits for its row', async () => {
    const id = await save(fx.asA, words('Archived while the plan waited'), 'inbox');
    const answer = await overtaken(id, archivedIn(id), () => move(fx.asA, [id], 'team', 'inbox'));
    expect(answer).toEqual({ moved: 0, merged: 0, skipped: [{ id, reason: 'elsewhere' }] });
    expect(await place(id)).toEqual({ folder_node_id: inbox, status: 'archived' });
  });

  it('judges a widening only for a memory still in from: elsewhere comes first', async () => {
    // a@test writes the vault but does not manage it: from the vault to team widens.
    const filed = await save(fx.asA, words('Filed into the vault by hand'), 'vault');
    expect(await move(fx.asA, [filed], 'team', 'inbox')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: filed, reason: 'elsewhere' }],
    });
    // Planned from where it is, the widening counts again.
    expect(await move(fx.asA, [filed], 'team', 'vault')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: filed, reason: 'forbidden' }],
    });
    expect((await place(filed)).folder_node_id).toBe(vault);
  });

  it('answers same_folder for a memory still in from when from is the destination', async () => {
    const there = await save(fx.asA, words('Planned to stay in team'), 'team');
    expect(await move(fx.asA, [there], 'team', 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: there, reason: 'same_folder' }],
    });
  });

  it('takes only what is directly in from, not what is in a folder under it', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'inbox/later'));
    const under = await save(fx.asA, words('In a folder under the inbox'), 'inbox/later');
    expect(await move(fx.asA, [under], 'team', 'inbox')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: under, reason: 'elsewhere' }],
    });
    expect(await move(fx.asA, [under], 'team', 'inbox/later')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [],
    });
  });

  it('answers a from that is a file as one that holds no memory', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'inbox/plan.md', body: 'The plan', baseVersion: 0 });
    const id = await save(fx.asA, words('Next to the plan file'), 'inbox');
    expect(await move(fx.asA, [id], 'team', 'inbox/plan.md')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id, reason: 'elsewhere' }],
    });
    expect(await archive(fx.asA, [id], 'inbox/plan.md')).toEqual({
      archived: 0,
      skipped: [{ id, reason: 'elsewhere' }],
    });
    expect(await place(id)).toEqual({ folder_node_id: inbox, status: 'unreviewed' });
  });
});

describe('an archive with from', () => {
  it('archives only what is live and directly in from; the rest is skipped as elsewhere', async () => {
    const here = await save(fx.asA, words('Still in the inbox to archive'), 'inbox');
    const filed = await save(fx.asA, words('Filed by hand before the archive'), 'inbox');
    await move(fx.asAdmin, [filed], 'team');
    const archived = await save(fx.asA, words('Archived by hand already'), 'inbox');
    await archive(fx.asB, [archived]);
    const mine = await save(fx.asA, words('Private to a, not archived'));
    expect(await archive(fx.asA, [here, filed, archived, mine], 'inbox')).toEqual({
      archived: 1,
      skipped: [
        { id: filed, reason: 'elsewhere' },
        { id: archived, reason: 'elsewhere' },
        { id: mine, reason: 'elsewhere' },
      ],
    });
    expect(await place(here)).toEqual({ folder_node_id: inbox, status: 'archived' });
    expect(await place(filed)).toEqual({ folder_node_id: team, status: 'unreviewed' });
    expect(await place(mine)).toEqual({ folder_node_id: null, status: 'unreviewed' });
    // Without from, nothing changes: an archived one is not_live.
    expect(await archive(fx.asA, [archived])).toEqual({
      archived: 0,
      skipped: [{ id: archived, reason: 'not_live' }],
    });
  });

  it('lets not_found and forbidden win, and answers an unreadable from as a missing one', async () => {
    const hidden = await save(fx.asAdmin, words('Hidden from b, not archived'), 'vault');
    const readOnly = await save(fx.asA, words('Read only, not archived'), 'inbox');
    const one = await save(fx.asA, words('In the inbox, not archived'), 'inbox');
    expect(await archive(fx.asB, [hidden], 'inbox')).toEqual({
      archived: 0,
      skipped: [{ id: hidden, reason: 'not_found' }],
    });
    expect(await archive(asViewer, [readOnly], 'vault')).toEqual({
      archived: 0,
      skipped: [{ id: readOnly, reason: 'forbidden' }],
    });
    const unreadable = await archive(fx.asB, [one, hidden], 'vault');
    expect(unreadable).toEqual({
      archived: 0,
      skipped: [
        { id: one, reason: 'elsewhere' },
        { id: hidden, reason: 'not_found' },
      ],
    });
    expect(await archive(fx.asB, [one, hidden], 'nowhere')).toEqual(unreadable);
    expect((await place(one)).status).toBe('unreviewed');
    expect(await failure(archive(fx.asA, [one], ''))).toEqual({
      code: 'invalid_request',
      message: 'from is a folder path',
    });
  });

  it('skips as elsewhere a memory another call moves while this one waits for its row', async () => {
    const text = words('Moved before the archive could take it');
    const id = await save(fx.asA, text, 'inbox');
    const answer = await overtaken(id, await movedTo(id, text, team), () =>
      archive(fx.asA, [id], 'inbox'),
    );
    expect(answer).toEqual({ archived: 0, skipped: [{ id, reason: 'elsewhere' }] });
    expect(await place(id)).toEqual({ folder_node_id: team, status: 'unreviewed' });
  });

  it('takes only what is directly in from, not what is in a folder under it', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'inbox/someday'));
    const under = await save(
      fx.asA,
      words('In a folder under the inbox, to archive'),
      'inbox/someday',
    );
    expect(await archive(fx.asA, [under], 'inbox')).toEqual({
      archived: 0,
      skipped: [{ id: under, reason: 'elsewhere' }],
    });
    expect(await archive(fx.asA, [under], 'inbox/someday')).toEqual({ archived: 1, skipped: [] });
  });
});
