// DEV-37796: the policies of seven tables look a node up in the caller's sorted readable set, where they
// hashed all of it. The usual look-up asks for the set twice in a statement, which is nothing while the
// set is kept. In a transaction that has written nodes it is not, whatever others have kept (342, 440 and
// 442 of db/sql): every time a statement asks, Postgres works it out again, some 40 ms on a big workspace.
// So the policy of file_versions, which undelete and the skill routes read behind such a write, asks once
// (db/sql/102-readable-once.sql, 3.). Here each route runs on a database with the policies of before, and
// may work the set out no more often now, but for one that is named with its reason.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../src/crypto/index.ts';
import { putFile } from '../src/files/put.ts';
import { restoreFile } from '../src/files/restore.ts';
import { deleteGrant, putGrant } from '../src/grants/index.ts';
import * as domain from '../src/index.ts';
import { remember } from '../src/memories/remember.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { updateNodeMeta } from '../src/tree/meta.ts';
import { moveNode } from '../src/tree/move.ts';
import { restoreNode } from '../src/tree/restore.ts';
import type { Ctx } from '../src/types.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';
import { skillMd } from './skills/fixture.ts';

const BEFORE = readFileSync(
  new URL('../../db/test/support/readable-hashed.sql', import.meta.url),
  'utf8',
);
/** What file_versions would have with the look-up of the six other tables. */
const ASKING_TWICE = `
  select onebrain_deploy.policy('file_versions', 'file_versions_app', $ddl$
  create policy file_versions_app on file_versions for all to onebrain_app
    using (workspace_id = (select app_workspace_id())
           and case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id
                    then true else false end)
    with check (workspace_id = (select app_workspace_id()) and can_write(node_id))
  $ddl$);`;

/**
 * What publishes a skill whole and decides a proposal. Three open pull requests delete all four (1016, 1102
 * and 1113), so they are asked for by name: their routes are counted as long as they are there, and the
 * file still runs and passes the type check once they are gone.
 */
type Leaving = (ctx: Ctx, who: Caller, input: Record<string, unknown>) => Promise<unknown>;
const LEAVING = [
  'publishSkill',
  'restoreSkillRelease',
  'acceptImprovement',
  'dismissImprovement',
] as const;
const { publishSkill, restoreSkillRelease, acceptImprovement, dismissImprovement } =
  domain as unknown as Partial<Record<(typeof LEAVING)[number], Leaving>>;

type Counts = Record<string, number>;
const fixtures: Fixture[] = [];
let now: Counts;
let before: Counts;
let askingTwice: Counts;

/** How often each route works the caller's set out, in a database with these policies. */
async function counted(policies?: string): Promise<Counts> {
  const fx = await setup();
  fixtures.push(fx);
  const pg = fx.admin.$client;
  if (policies) await pg.unsafe(policies);
  // Else the plans, and with them the counts, could hang on when autovacuum comes by.
  await pg.unsafe(`do $$ declare t text; begin
    foreach t in array array['nodes', 'grants', 'file_versions', 'skill_versions', 'improvements', 'workspace_members'] loop
      execute format('alter table %I set (autovacuum_enabled = false)', t);
    end loop; end $$;
    create sequence test_computed;
    alter function readable_node_ids_now() rename to readable_node_ids_counted;
    create function readable_node_ids_now() returns uuid[]
    language plpgsql stable security definer set search_path = public, pg_temp as $$
    begin
      perform nextval('test_computed');
      return readable_node_ids_counted();
    end $$;
    revoke execute on function readable_node_ids_now() from public;
    grant execute on function readable_node_ids_now() to onebrain_owner;`);

  const admin = await addAdmin(fx);
  const put = (path: string, body = 'one', baseVersion = 0, ctx: Ctx = fx.ctx, who = admin) =>
    putFile(ctx, who, { path, body, baseVersion });
  /** Another's proposal for a file that is not there yet, so its node has no version. */
  const propose = async (folder: string, name: string, body: string) => {
    const id = randomUUID();
    await fx.admin.transaction(async (tx) => {
      const [title, why, text] = await Promise.all(
        Object.entries({ title_enc: 'New', why_enc: 'Asked for', new_body_enc: body }).map(
          ([column, value]) =>
            encryptField(tx, fx.ctx, fx.kenso, `improvements.${column}`, id, value),
        ),
      );
      await tx.execute(sql`
        with file as (
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, current_version)
          select workspace_id, id, 'file', ${name}, path || '/' || ${name}, ancestors || id, ${fx.a}, 0
            from nodes where workspace_id = ${fx.kenso} and path = ${folder} returning id)
        insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
        select ${id}, ${fx.kenso}, id, 0, ${title}, ${why}, ${text}, ${fx.a} from file`);
    });
    return id;
  };
  const files = ['a/edit.md', 'a/old.md', 'a/gone.md', 'a/drop.md', 'b/deep/one.md', 'b/two.md'];
  for (const path of [...files, 'moving/x.md', 'dropping/x.md', 'maker/notes.md']) await put(path);
  await put('skills/proposed/notes.md');
  await put('a/old.md', 'two', 1);
  for (const name of ['tool', 'dropped']) {
    await put(`skills/${name}/SKILL.md`, skillMd(name));
    await put(`skills/${name}/ref.md`);
  }
  await put('skills/tool/ref.md', 'two', 1);
  await put('skills/tool/more.md');
  const ids = Object.fromEntries(
    (await pg`select path, id from nodes where workspace_id = ${fx.kenso}`).map((row) => [
      row.path as string,
      row.id as string,
    ]),
  );
  for (const path of ['a/gone.md', 'b', 'skills/dropped']) {
    await deleteNode(fx.ctx, admin, { path });
  }

  const proposed = {
    skill: await propose('skills/proposed', 'SKILL.md', skillMd('proposed')),
    file: await propose('a', 'proposed.md', 'one'),
  };

  const undelete = (path: string) => (ctx: Ctx) =>
    restoreNode(ctx, admin, { id: ids[path] as string });
  const grant = { path: 'a', principal: 'a@test' };
  const routes: Record<string, (ctx: Ctx, who: Caller) => Promise<unknown>> = {
    'undelete of a file': undelete('a/gone.md'),
    'undelete of a folder': undelete('b'),
    'undelete of a skill': undelete('skills/dropped'),
    ...(publishSkill && {
      'a new skill': (ctx) =>
        publishSkill(ctx, admin, {
          name: 'fresh',
          mode: 'publish',
          files: [
            { path: 'SKILL.md', body: skillMd('fresh'), baseVersion: 0 },
            { path: 'ref.md', body: 'one', baseVersion: 0 },
          ],
        }),
    }),
    "a skill's file deleted": (ctx) => deleteNode(ctx, admin, { path: 'skills/tool/more.md' }),
    'a new file in a skill': (ctx) => put('skills/tool/new.md', 'one', 0, ctx),
    'SKILL.md written as a file': (ctx) => put('maker/SKILL.md', skillMd('maker'), 0, ctx),
    // Its second: the SKILL.md and one more file, as they were first written.
    ...(restoreSkillRelease && {
      "a skill's older release back": (ctx) =>
        restoreSkillRelease(ctx, admin, { name: 'tool', version: 2 }),
    }),
    'a new file': (ctx) => put('a/new.md', 'one', 0, ctx),
    'an edit': (ctx) => put('a/edit.md', 'two', 1, ctx),
    "an editor's edit": (ctx) => put('a/edit.md', 'three', 2, ctx, fx.asA),
    'an older version of a file back': (ctx) =>
      restoreFile(ctx, admin, { path: 'a/old.md', version: 1 }),
    'a file deleted': (ctx) => deleteNode(ctx, admin, { path: 'a/drop.md' }),
    'a folder deleted': (ctx) => deleteNode(ctx, admin, { path: 'dropping' }),
    'a folder moved': (ctx) => moveNode(ctx, admin, { path: 'moving', to: 'a/moved' }),
    'a grant given': (ctx) => putGrant(ctx, admin, { ...grant, role: 'edit' }),
    'a grant taken back': (ctx) => deleteGrant(ctx, admin, grant),
    "a file's facts changed": (ctx) =>
      updateNodeMeta(ctx, admin, { path: 'a/edit.md', tags: ['x'] }),
    'a memory saved': (ctx) =>
      remember(ctx, admin, { text: 'The ferry leaves at noon', folder: 'a' }),
    // It reads the proposal back behind the write that makes its folder a skill.
    ...(acceptImprovement && {
      'a proposed new skill accepted': (ctx) =>
        acceptImprovement(ctx, admin, { id: proposed.skill }),
    }),
    ...(dismissImprovement && {
      'a proposed new file dismissed': (ctx) =>
        dismissImprovement(ctx, admin, { id: proposed.file }),
    }),
  };
  // The routes run read committed, as every request does: a folder moves in no other transaction (442,
  // nothing below a file). Each statement then has a snapshot of its own, and still another test file's
  // commit adds no computation: what a kept set goes by is the changes to access in this database (440),
  // where nothing but the route writes, and not the snapshot, which every commit on the server moves. So
  // here somebody commits all the while, and a test below says that it does not show. And each route
  // starts as the first request after a change to access, with no set kept for it: its count is its own
  // and not that of the routes before it.
  let committing = true;
  const others = (async () => {
    while (committing) await pg`select pg_current_xact_id()`;
  })();
  const counts: Counts = {};
  try {
    for (const [name, route] of Object.entries(routes)) {
      await pg`insert into access_changes default values`;
      await pg`select setval('test_computed', 1, false)`;
      await route(fx.ctx, admin);
      const [row] = await pg`
        select case when is_called then last_value::int else 0 end as n from test_computed`;
      counts[name] = row?.n as number;
    }
  } finally {
    committing = false;
    await others;
  }
  return counts;
}

beforeAll(async () => {
  [now, before, askingTwice] = (await Promise.all([
    counted(),
    counted(BEFORE),
    counted(ASKING_TWICE),
  ])) as [Counts, Counts, Counts];
}, 120_000);
afterAll(() => Promise.all(fixtures.map((fx) => fx.close())));

/** The routes that work the set out more often than with the policies of before, and how much more. */
const more = (counts: Counts): Counts =>
  Object.fromEntries(
    Object.entries(before)
      .map(([route, was]) => [route, (counts[route] ?? 0) - was] as const)
      .filter(([, extra]) => extra > 0),
  );

it('no route works the readable set out more often than with the policies that hashed it, but one', () => {
  // The policy of improvements asks twice, and accepting a new skill reads the proposal back behind the
  // write that made its folder a skill. Asked for once, the set would be worked out 14 times there again,
  // but each read that goes through many proposals would run a subplan for each (32-access-fast.sql).
  const known = acceptImprovement ? { 'a proposed new skill accepted': 1 } : {};
  expect(more(now), JSON.stringify({ now, before })).toEqual(known);
});

it('undelete and the skill routes would, if the policy of file_versions asked for it twice', () => {
  expect(Object.keys(more(askingTwice))).toEqual(
    expect.arrayContaining([
      'undelete of a file',
      'SKILL.md written as a file',
      'a new file in a skill',
      ...(publishSkill ? ['a new skill'] : []),
    ]),
  );
});

it("counts the route's own work: what others commit meanwhile adds nothing", () => {
  // These write no node, so they work the set out once and keep it. Were it kept for a snapshot, as it was
  // before 440, they would again for each statement: 2, 2, 4 and 4 times.
  const once = {
    'an edit': 1,
    "an editor's edit": 1,
    'an older version of a file back': 1,
    'a memory saved': 1,
  };
  for (const counts of [now, before, askingTwice]) expect(counts).toMatchObject(once);
});

it('counts every route of the code that open pull requests delete, for as long as it is there', () => {
  // All four go together. One that only got another name would leave the counts above without a word.
  const here = LEAVING.filter(
    (name) => typeof (domain as Record<string, unknown>)[name] === 'function',
  );
  expect([[], [...LEAVING]]).toContainEqual(here);
});
