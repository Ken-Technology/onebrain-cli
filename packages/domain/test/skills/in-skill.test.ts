// DEV-37209: releaseSkill asks by the file's id whether a skill holds it (inSkill, src/skills/release.ts),
// where it read the file back and joined nodes to itself: two statements, and each worked out the list of
// everything the caller may read. skillIdAbove is that join, unchanged, so here it says what a write has to
// answer: refused or not, a release or none, for every file and every kind of caller.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, nodes, type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { eachTransaction } from '@onebrain/db/testing';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explicitWritePolicy } from '../../src/access/write-policy.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { loopCaller } from '../../src/loop/guard.ts';
import { inSkill, releaseSkill, skillIdAbove } from '../../src/skills/release.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { moveNode } from '../../src/tree/move.ts';
import { restoreNode } from '../../src/tree/restore.ts';
import { numbers, oneOf, testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { holdAudit, untilWaiting } from '../tree-invariant.ts';
import { skillMd } from './fixture.ts';

let fx: LoopFixture;
let viewer: Caller; // reads the open folders, and writes only where a grant lets them
let agent: Caller; // a's own
let bot: Caller; // the workspace's own: it reads and writes what it was granted
beforeAll(async () => {
  fx = await loopFixture();
  const { id: viewerId } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'viewer@test', 'viewer@test', ${fx.kenso}) returning id`);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${fx.kenso}, ${viewerId}, 'viewer')`);
  viewer = testCaller({ principalId: viewerId, workspaceId: fx.kenso, role: 'viewer' });
  const agentOf = async (owner: string | null): Promise<Caller> => {
    const { id } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${owner ? 'agent' : 'bot'}, ${fx.kenso}, ${owner ? 'user' : 'workspace'}, ${owner}) returning id`);
    return testCaller({
      principalId: id,
      kind: 'agent',
      email: null,
      ownerPrincipalId: owner,
      actsAs: owner ?? id,
      workspaceId: fx.kenso,
      role: owner ? 'editor' : null,
    });
  };
  agent = await agentOf(fx.asA.principalId);
  bot = await agentOf(null);
});
afterAll(() => fx?.close());

/** The next version of a file, by a@test unless another caller is given. */
const write = async (path: string, body: string, caller = fx.asA) => {
  const row = await fx.one<{ v: number } | undefined>(sql`
    select current_version as v from nodes
     where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`);
  return putFile(fx.ctx, caller, { path, body, baseVersion: row?.v ?? 0 });
};
/** What the caller hears: 'written', or the code of the refusal, Postgres's when it was the one to refuse. */
const said = (write: Promise<unknown>) =>
  write.then(
    () => 'written',
    (error: { code?: string; cause?: { code?: string } }) =>
      error.code ?? error.cause?.code ?? String(error),
  );
/** How many releases each skill has, by its id. */
const releases = async (db: Db | Tx = fx.admin) => {
  const rows = await db.execute<{ id: string; n: number }>(
    sql`select node_id as id, count(*)::int as n from skill_versions group by node_id`,
  );
  return new Map(rows.map((row) => [row.id, row.n]));
};
/** The skills that got a release since `before`, once for each release. */
const cutSince = (before: Map<string, number>, after: Map<string, number>) =>
  [...after].flatMap(([id, n]) => Array<string>(n - (before.get(id) ?? 0)).fill(id));
const idAt = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    )
  ).id;

describe('every node of a random tree', () => {
  type Item = { id: string; path: string; ancestors: string[]; kind: 'file' | 'folder' | 'skill' };
  const tree: Item[] = [];
  const CALLERS: [string, () => Caller][] = [
    ['an admin', () => fx.asAdmin],
    ['an editor, shut out of the restricted folders without a grant', () => fx.asA],
    ['a viewer with grants', () => viewer],
    ['the AI client of the editor', () => ({ ...fx.asA, via: 'mcp' })],
    ['an agent of the editor', () => agent],
    ["the workspace's agent, with grants alone", () => bot],
  ];

  beforeAll(async () => {
    const random = numbers(37209);
    const add = async (kind: Item['kind'], parent: Item | undefined, name: string) => {
      const path = parent ? `${parent.path}/${name}` : name;
      const ancestors = parent ? [...parent.ancestors, parent.id] : [];
      const file = kind === 'file';
      const policy = random() < 0.8 ? 'inherit' : oneOf(random, ['direct', 'review']);
      const { id } = await fx.one<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           visibility, access, write_policy, current_version)
        values (${fx.kenso}, ${parent?.id ?? null}, ${kind}, ${name}, ${path},
                ${`{${ancestors.join(',')}}`}::uuid[], ${fx.asA.principalId}, 'workspace',
                ${file ? null : random() < 0.2 ? 'restricted' : 'open'}, ${file ? null : policy},
                ${file ? 0 : null})
        returning id`);
      const item = { id, path, ancestors, kind };
      tree.push(item);
      return item;
    };
    for (let i = 0; i < 60; i++) {
      const above = tree.filter((item) => item.kind !== 'file' && item.ancestors.length < 5);
      const kind =
        i < 4 ? 'folder' : oneOf(random, ['file', 'file', 'file', 'skill', 'folder'] as const);
      const item = await add(kind, i < 4 ? undefined : oneOf(random, above), `tree-${kind}-${i}`);
      const grantee =
        random() < 0.25
          ? oneOf(random, [viewer, bot, fx.asA])
          : kind === 'skill' && random() < 0.5
            ? bot
            : null;
      if (grantee) {
        await fx.admin.execute(sql`
          insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
          values (${fx.kenso}, ${item.id}, 'principal', ${grantee.principalId}, 'edit')`);
      }
      if (kind !== 'skill') continue;
      // A skill has a SKILL.md, or no release of it is ever cut.
      const text = await add('file', item, 'SKILL.md');
      await fx.admin.transaction(async (tx) => {
        const id = randomUUID();
        const body = skillMd(`tree-${kind}-${i}`);
        const sealed = await encryptField(tx, fx.ctx, fx.kenso, 'file_versions.body_enc', id, body);
        await tx.execute(sql`
          insert into file_versions (id, workspace_id, node_id, version, body_enc, body_hash,
                                     change_kind, author_principal_id, via, size_bytes)
          values (${id}, ${fx.kenso}, ${text.id}, 1, ${sealed}, 'h', 'create',
                  ${fx.asA.principalId}, 'rest', ${body.length})`);
        await tx.execute(sql`update nodes set current_version = 1 where id = ${text.id}`);
      });
    }
    // Some of it deleted since, a folder without what it holds: nobody reads what is under it.
    for (const item of tree.slice(4)) {
      if (item.path.endsWith('SKILL.md') || random() >= 0.06) continue;
      await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${item.id}`);
    }
  }, 120_000);

  it.each(CALLERS)(
    'inSkill says yes where skillIdAbove names a skill, seen or not: %s',
    async (_who, caller) => {
      const [before, now] = await withPrincipal(fx.ctx.db, caller(), async (tx) => [
        await Promise.all(
          tree.map(async ({ id }) => (await skillIdAbove(tx, fx.kenso, id)) !== null),
        ),
        await Promise.all(tree.map(({ id }) => inSkill(tx, id))),
      ]);
      expect(now).toEqual(before);
      // The tree has what this is about.
      expect(now?.filter((yes) => yes).length).toBeGreaterThan(3);
      expect(now?.filter((yes) => !yes).length).toBeGreaterThan(20);
    },
    120_000,
  );

  it.each(CALLERS)(
    'the same 403 and the same release on every file they may write: %s',
    async (who, by) => {
      const caller = by();
      const files = tree.filter(({ kind, path }) => kind === 'file' && !path.endsWith('SKILL.md'));
      // What the statements a write asked before say of each file, as this caller.
      const expected = await withPrincipal(fx.ctx.db, caller, async (tx) => {
        const mayWrite = async (id: string) => {
          const [row] = await tx.execute<{ level: string | null }>(
            sql`select node_access(${id}::uuid) as level`,
          );
          return row?.level === 'edit' || row?.level === 'manage';
        };
        const each = [];
        for (const { id, path } of files) {
          if (!(await mayWrite(id))) continue;
          const skill = await skillIdAbove(tx, fx.kenso, id);
          const policy = await explicitWritePolicy(tx, id);
          if (
            (caller.kind === 'agent' || caller.via === 'mcp') &&
            (policy === null ? skill !== null : policy === 'review')
          ) {
            each.push({ path, said: 'forbidden', cut: [] });
          } else if (skill !== null && !(await mayWrite(skill))) {
            // A fault main has too: who reads the skill above the file and may not write it cannot save
            // the file, because Postgres refuses the release (42501, a 500 from the API).
            each.push({ path, said: '42501', cut: [] });
          } else {
            each.push({ path, said: 'written', cut: skill === null ? [] : [skill] });
          }
        }
        return each;
      });
      const got = [];
      let before = await releases();
      for (const { path } of expected) {
        const answer = await said(write(path, `${who} was here`, caller));
        const after = await releases();
        got.push({ path, said: answer, cut: cutSince(before, after) });
        before = after;
      }
      expect(got).toEqual(expected);
      expect(expected.length).toBeGreaterThan(3);
    },
    120_000,
  );

  it('the loop, whose role may not call the function a write asks, releases the same skills as before', async () => {
    const undone = new Error('undone');
    let inOne = 0;
    let inNone = 0;
    for (const item of tree) {
      if (item.kind !== 'file' || item.path.endsWith('SKILL.md')) continue;
      const run = withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
        const [node] = await tx.select().from(nodes).where(eq(nodes.id, item.id));
        if (!node) throw undone;
        const skill = await skillIdAbove(tx, fx.kenso, item.id);
        const before = await releases(tx);
        await releaseSkill(tx, fx.ctx, loopCaller(fx.kenso, agentId), node);
        expect(cutSince(before, await releases(tx)), item.path).toEqual(skill ? [skill] : []);
        if (skill) inOne += 1;
        else inNone += 1;
        throw undone;
      });
      await expect(run).rejects.toBe(undone);
    }
    expect(Math.min(inOne, inNone)).toBeGreaterThan(3);
  }, 120_000);
});

describe('a write that waits while a person moves the file into a skill', () => {
  // The write finds the file at its old path, then waits for the row the move holds. Asked before that
  // lock, or by the path the write came with, no skill would hold the file.
  it.each([
    ['an agent', 'forbidden', ['SKILL.md', 'notes.md'], 'one'],
    ['a person', 'written', ['SKILL.md', 'notes.md'], 'two'],
  ] as const)('%s: %s', async (who, answer, files, kept) => {
    const top = `race-${answer}`;
    const skill = `${top}/tool-${answer}`;
    await write(`${top}/notes.md`, 'one');
    await write(`${skill}/SKILL.md`, skillMd(`tool-${answer}`));
    const audit = await holdAudit(fx.admin.$client, fx.kenso);
    const move = moveNode(fx.ctx, fx.asAdmin, {
      path: `${top}/notes.md`,
      to: `${skill}/notes.md`,
    });
    move.catch(() => {}); // awaited below
    await untilWaiting(fx.admin.$client, 1);
    const caller = who === 'an agent' ? agent : fx.asA;
    const late = said(write(`${top}/notes.md`, 'two', caller));
    await untilWaiting(fx.admin.$client, 2);
    await audit.release();
    await move;
    expect(await late).toBe(answer);
    // Release 1 is SKILL.md's, 2 the move's, and 3 the person's write.
    const cut = await fx.admin.execute<{ version: number; files: Record<string, string> }>(sql`
      select version, files from skill_versions where node_id = ${await idAt(skill)} order by version`);
    expect(cut.map((row) => row.version)).toEqual(kept === 'two' ? [1, 2, 3] : [1, 2]);
    expect(Object.keys(cut.at(-1)?.files ?? {}).sort()).toEqual(files);
    const { v } = await fx.one<{ v: number }>(
      sql`select current_version as v from nodes where path = ${`${skill}/notes.md`}`,
    );
    expect(v).toBe(kept === 'two' ? 2 : 1);
  });
});

describe('a restore of an old version while a person moves the folder of the file', () => {
  // The first of the two stops at its last statement, the audit event, with its rows locked. The second
  // has found the file or the folder at its old path and waits for the row of the file. In the end the
  // newest release holds the restored version when the file is in the skill, and no notes.md when not.
  // The last column is what each release says, in order: does it hold the restored version?
  it.each([
    // Release 1 is SKILL.md's. Asked before the lock, the restore finds no skill, and release 3 is missing.
    ['into a skill', 'the move first', [false, false, true]],
    ['into a skill', 'the restore first', [false, true]],
    // Releases 1 to 3 are SKILL.md's and the two versions'. Outside, the restore cuts none.
    ['out of a skill', 'the move first', [false, false, false, false]],
    ['out of a skill', 'the restore first', [false, false, false, true, false]],
  ] as const)('%s, %s', async (where, order, holds) => {
    const into = where === 'into a skill';
    const moveFirst = order === 'the move first';
    const name = `tool-${into ? 'into' : 'out'}-${moveFirst ? 'move' : 'restore'}`;
    const top = `restore-race-${name}`;
    const skill = `${top}/${name}`;
    const [from, to] = into ? [`${top}/docs`, `${skill}/docs`] : [`${skill}/docs`, `${top}/docs`];
    await write(`${skill}/SKILL.md`, skillMd(name));
    await write(`${from}/notes.md`, 'one');
    await write(`${from}/notes.md`, 'two');
    const file = await idAt(`${from}/notes.md`);

    const move = () => moveNode(fx.ctx, fx.asAdmin, { path: from, to });
    const restore = () => restoreFile(fx.ctx, fx.asA, { path: `${from}/notes.md`, version: 1 });
    const audit = await holdAudit(fx.admin.$client, fx.kenso);
    const first = moveFirst ? move() : restore();
    first.catch(() => {}); // awaited below
    await untilWaiting(fx.admin.$client, 1);
    const second = moveFirst ? restore() : move();
    second.catch(() => {}); // awaited below
    const waits = await untilWaiting(fx.admin.$client, 2);
    await audit.release();
    await Promise.all([first, second]);
    // The second waited for the row, and not for the audit event as the first: that would be no race.
    expect(waits).toEqual(['advisory', 'transactionid']);

    const now = await fx.one<{ path: string; version: number; kind: string; id: string }>(sql`
      select n.path, v.version, v.change_kind::text as kind, v.id
        from nodes n join file_versions v on v.node_id = n.id and v.version = n.current_version
       where n.id = ${file}`);
    expect(now).toMatchObject({ path: `${to}/notes.md`, version: 3, kind: 'restore' });
    const cut = await fx.admin.execute<{ files: Record<string, string> }>(sql`
      select files from skill_versions where node_id = ${await idAt(skill)} order by version`);
    expect(cut.map(({ files }) => files['docs/notes.md'] === now.id)).toEqual(holds);
    expect(Object.keys(cut.at(-1)?.files ?? {}).sort()).toEqual(
      into ? ['SKILL.md', 'docs/notes.md'] : ['SKILL.md'],
    );
  });
});

it('a skill folder named null at the top level is a skill like any other', async () => {
  await write('null/SKILL.md', skillMd('"null"'));
  const skill = await idAt('null');
  let before = await releases();
  expect(await said(write('null/agent.md', 'x', agent))).toBe('forbidden');
  expect(cutSince(before, await releases())).toEqual([]);
  before = await releases();
  expect(await said(write('null/person.md', 'x'))).toBe('written');
  expect(cutSince(before, await releases())).toEqual([skill]);
});

it('who may write a file but not see the skill above it cuts no release', async () => {
  await write('hidden/SKILL.md', skillMd('hidden'));
  await write('hidden/open.md', 'one');
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where id = ${await idAt('hidden')}`,
  );
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${await idAt('hidden/open.md')}, 'principal', ${viewer.principalId}, 'edit')`);
  const before = await releases();
  expect(await said(write('hidden/open.md', 'two', viewer))).toBe('written');
  expect(cutSince(before, await releases())).toEqual([]);
  // The same file by someone who sees the skill.
  expect(await said(write('hidden/open.md', 'three', fx.asAdmin))).toBe('written');
  expect(cutSince(before, await releases())).toEqual([await idAt('hidden')]);
});

describe('all four that call releaseSkill for one file', () => {
  const deletedId = async (path: string) =>
    (
      await fx.one<{ id: string }>(sql`
        select id from nodes where workspace_id = ${fx.kenso} and path = ${path}
           and deleted_at is not null`)
    ).id;

  it.each([
    ['in a skill', 'four/tool-four', 1],
    ['in none', 'four/plain', 0],
  ])('%s', async (_where, folder, each) => {
    if (each) await write(`${folder}/SKILL.md`, skillMd('tool-four'));
    await write(`${folder}/kept.md`, 'one');
    await write(`four/from-${each}.md`, 'one');
    const steps: [string, () => Promise<unknown>][] = [
      ['a write', () => write(`${folder}/kept.md`, 'two')],
      [
        'a restore of an old version',
        () => restoreFile(fx.ctx, fx.asA, { path: `${folder}/kept.md`, version: 1 }),
      ],
      [
        'a move',
        () =>
          moveNode(fx.ctx, fx.asAdmin, {
            path: `four/from-${each}.md`,
            to: `${folder}/moved.md`,
          }),
      ],
    ];
    const skill = await idAt(folder);
    for (const [step, run] of steps) {
      const before = await releases();
      await run();
      expect(cutSince(before, await releases()), step).toEqual(each ? [skill] : []);
    }
    await deleteNode(fx.ctx, fx.asA, { path: `${folder}/moved.md` });
    const before = await releases();
    await restoreNode(fx.ctx, fx.asA, { id: await deletedId(`${folder}/moved.md`) });
    expect(cutSince(before, await releases()), 'an undelete').toEqual(each ? [skill] : []);
  });
});

describe('the lists of everything the caller may read that a write works out', () => {
  let counting: Db;
  let countingAll: Db; // the same with no list kept: one for each time a statement asks for it
  let lists = 0;
  beforeAll(async () => {
    // Every computation of the list counts itself, for the transaction.
    const admin = fx.admin.$client;
    await admin`alter function readable_node_ids_now() rename to readable_node_ids_counted`;
    await admin.unsafe(`
      create function readable_node_ids_now() returns uuid[]
      language plpgsql stable security definer set search_path = public, pg_temp as $$
      begin
        perform set_config('test.computed',
          (coalesce(nullif(current_setting('test.computed', true), ''), '0')::int + 1)::text, true);
        return readable_node_ids_counted();
      end $$`);
    await admin`alter function readable_node_ids_now() owner to onebrain_owner`;
    await admin`revoke execute on function readable_node_ids_now() from public`;
    // One snapshot for the whole write, so that no other test file's commit adds a computation.
    const count = (...settings: string[]) =>
      eachTransaction(fx.ctx.db, {
        start: async (ask) => {
          await ask('set transaction isolation level repeatable read');
          for (const setting of settings) await ask(setting);
        },
        end: async (ask) => {
          const [row] = await ask(
            `select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`,
          );
          lists = row?.n as number;
        },
      });
    counting = count();
    // The mark of a transaction that changed access (342-readable-after-write.sql): no list is kept.
    countingAll = count(`select set_config('app.readable_written', 'on', true)`);
    await write('lists/deep/here.md', 'one');
    await write('lists/tool-lists/SKILL.md', skillMd('tool-lists'));
    await write('lists/tool-lists/ref.md', 'one');
  });

  it('counts one for a read of the tree', async () => {
    await withPrincipal(counting, fx.asA, (tx) => tx.execute(sql`select count(*) from nodes`));
    expect(lists).toBe(1);
  });

  // At most, so a change that makes the write's other statements cheaper does not fail here. The join
  // works the list out twice or four times, by the plan Postgres picks: hence the two numbers before.
  it.each([
    ['an edit by a person, 9 or 11 before', 'here.md', () => fx.asA, 5],
    ['an edit by an agent, 9 or 11 before', 'here.md', () => agent, 5],
    ['a new file by a person, 13 or 15 before', 'person.md', () => fx.asA, 9],
    // More than a person's: whether an agent may write there is asked too, before (files/put.ts).
    ['a new file by an agent, 15 or 19 before', 'agent.md', () => agent, 13],
  ])('%s', async (_what, name, caller, most) => {
    const path = `lists/deep/${name}`;
    const [file] = await fx.admin
      .select()
      .from(nodes)
      .where(and(eq(nodes.path, path), isNull(nodes.deletedAt)));
    await putFile({ ...fx.ctx, db: counting }, caller(), {
      path,
      body: 'another text',
      baseVersion: file?.currentVersion ?? 0,
    });
    expect(lists).toBeLessThanOrEqual(most);
  });

  // Since DEV-35560 an edit and a new file stay under the numbers above without the question too. These
  // two do not: they are what fails when releaseSkill goes back to the join. A list that is kept can hide
  // what the join costs a restore, so there none is: countingAll.
  it('a restore of an old version when no list is kept, 12 or 14 before', async () => {
    const path = 'lists/deep/old.md';
    await write(path, 'one');
    await write(path, 'two');
    await restoreFile({ ...fx.ctx, db: countingAll }, fx.asA, { path, version: 1 });
    expect(lists).toBeLessThanOrEqual(8);
  });

  it('an undelete, 9 or 11 before', async () => {
    const path = 'lists/deep/gone.md';
    await write(path, 'one');
    const id = await idAt(path);
    await deleteNode(fx.ctx, fx.asA, { path });
    await restoreNode({ ...fx.ctx, db: counting }, fx.asA, { id });
    expect(lists).toBeLessThanOrEqual(5);
  });

  it('a write inside a skill works out no more than before', async () => {
    await putFile({ ...fx.ctx, db: counting }, fx.asA, {
      path: 'lists/tool-lists/ref.md',
      body: 'another text',
      baseVersion: 1,
    });
    expect(lists).toBeLessThanOrEqual(18);
  });
});
