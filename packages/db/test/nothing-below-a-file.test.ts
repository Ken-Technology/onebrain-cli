// packages/db/sql/442-nothing-below-a-file.sql (DEV-35560): the database refuses a node whose parent or
// ancestor is a file, and a node that others name and that becomes a file, whichever role a request or a
// job runs as. readable_node_ids_now() leans on it: it does not ask what lies below a deleted file
// (441-deleted-files-no-keys.sql). Every write here is SQL sent straight to Postgres: what the
// application refuses before it writes is tested in packages/domain.
import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { runMigrations } from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

type Write = (tx: postgres.TransactionSql) => Promise<unknown>;
type Isolation = 'read committed' | 'repeatable read' | 'serializable';

let database: TestDatabase;
let admin: Sql;
let app: Sql;
let loop: Sql;
let caller: Caller;

/** Runs `write` in a transaction with the caller's settings. */
const inTx = (on: Sql, write: Write, isolation: Isolation = 'read committed') =>
  on.begin(`isolation level ${isolation}`, async (tx) => {
    await tx`select set_config('app.workspace_id', ${caller.workspaceId}, true),
                    set_config('app.principal_id', ${caller.principalId}, true),
                    set_config('app.acts_as', ${caller.actsAs}, true)`;
    return write(tx);
  });
/** 'written', or what refused it: the constraint's name for this guard, else the SQLSTATE. */
const outcome = (done: Promise<unknown>) =>
  done.then(
    () => 'written',
    (error) => (error.code === '23514' ? error.constraint_name : error.code) as string,
  );
const GUARD = 'nodes_nothing_below_file';

/** Adds a node as the application does: path and ancestors from its parent's row. */
const add =
  (kind: string, name: string, parent: string | null = null, deleted = false): Write =>
  (tx) =>
    parent === null
      ? tx`insert into nodes (workspace_id, kind, name, path, owner_principal_id)
           values (${caller.workspaceId}, ${kind}, ${name}, ${name}, ${caller.actsAs})`
      : tx`insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, deleted_at)
           select workspace_id, id, ${kind}, ${name}, path || '/' || ${name}::text, ancestors || id,
                  owner_principal_id, case when ${deleted} then now() end
             from nodes where path = ${parent}`;
const become =
  (path: string, kind: string): Write =>
  (tx) =>
    tx`update nodes set kind = ${kind} where path = ${path}`;
const moveTo =
  (path: string, parent: string): Write =>
  (tx) =>
    tx`update nodes n set parent_id = p.id, path = p.path || '/' || n.name, ancestors = p.ancestors || p.id
         from nodes p where p.path = ${parent} and n.path = ${path}`;
const write = (how: Write, on: Sql = app) => outcome(inTx(on, how));
/** As onebrain_owner, which the definer functions and the sql/ files run as. */
const asOwner =
  (how: Write): Write =>
  async (tx) => {
    await tx`set local role onebrain_owner`;
    await how(tx);
  };
/** Adds a node as the admin and answers its id. It has a version: a restore leaves a file with none. */
const made = async (kind: string, name: string, parent: string | null = null, deleted = false) => {
  expect(await write(add(kind, name, parent, deleted), admin)).toBe('written');
  const [row] = await admin`update nodes set current_version = 1
    where workspace_id = ${caller.workspaceId} and path = ${parent ? `${parent}/${name}` : name}
    returning id`;
  return row?.id as string;
};
/** A name no other test has. */
const fresh = (start: string) => `${start}-${randomUUID().slice(0, 8)}`;
/** A node with every column given: what a request can send past the application. */
const raw =
  (row: {
    id?: string;
    kind: string;
    name: string;
    parent?: string | null;
    ancestors?: string[];
    deleted?: boolean;
  }): Write =>
  (tx) =>
    tx`insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                          current_version, deleted_at)
       values (${row.id ?? randomUUID()}, ${caller.workspaceId}, ${row.parent ?? null}, ${row.kind}, ${row.name},
               ${row.name}, ${row.ancestors ?? []}::uuid[], ${caller.actsAs}, 1,
               case when ${row.deleted ?? false} then now() end)`;
const restore = (id: string) =>
  inTx(app, async (tx) => {
    const [row] = await tx`select outcome from restore_batch(${id})`;
    return row?.outcome as string;
  });

/** The nodes below a file, at any depth, each with the nearest one: the query 442's header gives. */
const belowFiles = async (on: Sql = admin) =>
  (
    await on`
      select distinct on (c.id) c.id, f.id as file_id
        from nodes c cross join lateral unnest(c.ancestors || c.parent_id) above(id)
        join nodes f on f.workspace_id = c.workspace_id and f.id = above.id and f.kind = 'file'
       order by c.id, cardinality(f.ancestors) desc`
  ).map((row) => `${row.id} below ${row.file_id}`);

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
  app = database.connect('app').$client;
  loop = database.connect('loop').$client;
  caller = await seed(database.connect('admin'), 'a');
  for (const how of [
    add('folder', 'dir'),
    add('file', 'f.md', 'dir'),
    add('file', 'g.md', 'dir'),
    add('folder', 'empty'),
    add('folder', 'full-of-deleted'),
    add('file', 'gone.md', 'full-of-deleted', true),
    add('file', 'top.md'),
  ]) {
    expect(await write(how)).toBe('written');
  }
});
afterAll(() => database?.drop());

// The app's role sends every request. The admin stands for whatever writes past the role's own guard:
// a definer function, a migration, a repair by hand.
describe.each([
  ['the API role', () => app],
  ['the owner and the admin', () => admin],
])('as %s', (_, on) => {
  it.each([
    ['a file below a file', add('file', 'c.md', 'dir/f.md')],
    ['a folder below a file', add('folder', 'c', 'dir/f.md')],
    ['a skill below a file at the top', add('skill', 'c', 'top.md')],
    ['a deleted node below a file', add('file', 'c.md', 'dir/f.md', true)],
    ['a file moved below a file', moveTo('dir/g.md', 'dir/f.md')],
    ['a folder moved below a file', moveTo('empty', 'dir/f.md')],
    ['a folder with a node that becomes a file', become('dir', 'file')],
    ['a folder with a deleted node that becomes a file', become('full-of-deleted', 'file')],
    ['an empty folder that becomes a file', become('empty', 'file')],
  ])('refuses %s', async (_name, how) => {
    expect(await write(how, on())).toBe(GUARD);
    expect(await belowFiles()).toEqual([]);
  });

  it('refuses a file and a node below it from one statement', async () => {
    // The API role is refused by row-level security first: it cannot see the file yet.
    const [file, child] = [randomUUID(), randomUUID()];
    const both: Write = (tx) => tx`
      insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id)
      values (${file}, ${caller.workspaceId}, null, 'file', 'one.md', 'one.md', '{}', ${caller.actsAs}),
             (${child}, ${caller.workspaceId}, ${file}, 'file', 'two.md', 'one.md/two.md',
              array[${file}::uuid], ${caller.actsAs})`;
    expect(await write(both, on())).toBe(on() === app ? '42501' : GUARD);
    expect(await belowFiles()).toEqual([]);
  });

  it.each([
    ['live, in a folder', false, true],
    ['deleted, in a folder', true, true],
    ['live, at the top', false, false],
    ['deleted, at the top', true, false],
  ])('refuses a node whose ancestors name a file (%s)', async (_name, deleted, inFolder) => {
    const named: Write = (tx) => tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, deleted_at)
      select d.workspace_id, case when ${inFolder} then d.id end, 'file', 'x.md', 'dir/x.md',
             case when ${inFolder} then array[f.id, d.id] else array[f.id] end, d.owner_principal_id,
             case when ${deleted} then now() end
        from nodes d, nodes f where d.path = 'dir' and f.path = 'top.md'`;
    expect(await write(named, on())).toBe(GUARD);
  });

  it('takes a node below a folder and below a skill, a move, and a folder that becomes a skill and back', async () => {
    const box = `box-${randomUUID().slice(0, 8)}`;
    for (const how of [
      add('folder', box),
      add('file', 'a.md', box),
      become(box, 'skill'),
      add('folder', 'refs', box),
      add('file', 'b.md', `${box}/refs`),
      moveTo(`${box}/a.md`, `${box}/refs`),
      become(box, 'folder'),
      (tx) => tx`update nodes set current_version = 1, updated_at = now() where path = 'dir/f.md'`,
    ] as Write[]) {
      expect(await write(how, on())).toBe('written');
    }
  });
});

it('refuses every role: the triggers name none but the owner, and him for his own ancestors alone', async () => {
  const triggers = await admin`
    select t.tgname as name, t.tgenabled as enabled, pg_get_triggerdef(t.oid) as made
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
     where t.tgrelid = 'nodes'::regclass and p.proname in ('nodes_nothing_below_file', 'nodes_line_guard')
     order by 1`;
  expect(triggers.map(({ name, enabled }) => [name, enabled])).toEqual([
    ['nodes_line_guard_insert', 'O'],
    ['nodes_line_guard_update', 'O'],
    ['nodes_nothing_below_file_insert', 'O'],
    ['nodes_nothing_below_file_update', 'O'],
  ]);
  const [, , insert, update] = triggers.map(({ made }) => made as string);
  expect(insert).not.toMatch(/current_user|deleted_at/i);
  expect(update).not.toMatch(/deleted_at/i);
  expect(update?.match(/current_user[^)]*/gi)).toEqual(["CURRENT_USER <> 'onebrain_owner'::name"]);
  expect(update).toMatch(/ancestors IS DISTINCT FROM old\.ancestors\) AND \(CURRENT_USER <> /);
});

// The security review of #1154: the ways to a node below a file that write no parent_id and no kind.
describe('the ways around a look at parent_id and kind', () => {
  it.each([
    ['the API role', () => app],
    ['the admin', () => admin],
  ])(
    'refuses ancestors that name a file, on a live row and on a deleted one (%s)',
    async (_, on) => {
      const dir = fresh('named');
      const dirId = await made('folder', dir);
      const file = await made('file', 'f.md', dir);
      const child = await made('file', 'c.md', dir);
      const gone = await made('file', 'gone.md', dir, true);
      for (const how of [
        (tx) => tx`update nodes set ancestors = ${[dirId, file]}::uuid[] where id = ${child}`,
        // Marked deleted in the same statement, which nodes_parent_guard does not look at.
        (tx) =>
          tx`update nodes set deleted_at = now(), ancestors = ${[dirId, file]}::uuid[] where id = ${child}`,
      ] as Write[]) {
        expect(await write(how, on())).toBe(GUARD);
      }
      // A row that is deleted already: the API role's policy shows it none, so its update finds no row.
      for (const how of [
        (tx) => tx`update nodes set ancestors = ${[dirId, file]}::uuid[] where id = ${gone}`,
        (tx) =>
          tx`update nodes set ancestors = ${[file]}::uuid[], parent_id = null where id = ${gone}`,
      ] as Write[]) {
        expect(await write(how, on())).toBe(on() === app ? 'written' : GUARD);
      }
      // So a restore has nothing to bring back below the file.
      expect([await restore(child), await restore(gone)]).toEqual(['not_found', 'restored']);
      expect(await belowFiles()).toEqual([]);
    },
  );

  it('refuses the loop ancestors that name a file as well, by its own guard', async () => {
    const dir = fresh('loop');
    const dirId = await made('folder', dir);
    const file = await made('file', 'f.md', dir);
    const child = await made('file', 'c.md', dir);
    const named: Write = (tx) =>
      tx`update nodes set ancestors = ${[dirId, file]}::uuid[] where id = ${child}`;
    expect(await write(named, loop)).toBe('OB403');
    expect(await belowFiles()).toEqual([]);
  });

  it.each([
    ['the loop', () => loop, GUARD],
    ['the admin', () => admin, GUARD],
    ['the owner', () => admin, GUARD],
    // Its policy refuses the row before the guard sees it.
    ['the API role', () => app, '42501'],
  ])(
    'refuses a change of id: a file does not take the id of a folder that holds a node (%s)',
    async (who, on, refusal) => {
      // The folder's id sorts first, so the scan frees it before the file takes it, and the foreign key
      // of the node in the folder, checked when the statement ends, finds a row with that id.
      const [dirId, file, spare] = ['00000000', '80000000', 'f0000000'].map(
        (start) => start + randomUUID().slice(8),
      ) as [string, string, string];
      const dir = fresh('swap');
      for (const how of [
        raw({ id: dirId, kind: 'folder', name: dir }),
        raw({ id: file, kind: 'file', name: `${dir}.md` }),
        add('file', 'held.md', dir),
      ]) {
        expect(await write(how, admin)).toBe('written');
      }
      const swap: Write = (tx) =>
        tx`update nodes set id = case when id = ${dirId} then ${spare}::uuid else ${dirId}::uuid end
          where id in (${dirId}, ${file})`;
      const alone: Write = (tx) => tx`update nodes set id = ${spare} where id = ${file}`;
      for (const how of [swap, alone]) {
        expect(await write(who === 'the owner' ? asOwner(how) : how, on())).toBe(refusal);
      }
      expect(await belowFiles()).toEqual([]);
    },
  );

  it('refuses a request a folder moved by its own update: the rows below it would keep ancestors that name the folder it left', async () => {
    const top = fresh('old');
    const topId = await made('folder', top);
    const moved = await made('folder', 'moved', top);
    const empty = await made('skill', fresh('empty'), top);
    const left = await made('file', 'left.md', `${top}/moved`);
    // Each statement alone was one the database took: the folder to the top with its file left behind,
    // the folder it left deleted for good, and a file with that folder's id.
    const toTop =
      (id: string): Write =>
      (tx) =>
        tx`update nodes set parent_id = null, path = name, ancestors = '{}' where id = ${id}`;
    for (const id of [moved, empty]) {
      expect(await write(toTop(id))).toBe(GUARD);
      expect(await write(toTop(id), loop)).toBe('OB403');
    }
    const lines = () =>
      admin`select id, ancestors from nodes where id in (${moved}, ${left}) order by path`;
    expect(await lines()).toEqual([
      { id: moved, ancestors: [topId] },
      { id: left, ancestors: [topId, moved] },
    ]);
    // move_subtree takes the file along, and a file, with nothing below it, moves by an update.
    const through: Write = (tx) => tx`select move_subtree(${moved}, null, ${`${top}-moved`})`;
    expect(await write(through)).toBe('written');
    expect(await lines()).toEqual([
      { id: moved, ancestors: [] },
      { id: left, ancestors: [moved] },
    ]);
    const fileUp: Write = (tx) =>
      tx`update nodes set parent_id = null, path = name, ancestors = '{}' where id = ${left}`;
    expect(await write(fileUp)).toBe('written');
    expect(await belowFiles()).toEqual([]);
  });

  it.each([
    ['the API role', () => app],
    ['the loop', () => loop],
  ])(
    "refuses a deleted row whose ancestors are not its parent's: an id that a file can take later (%s)",
    async (_, on) => {
      const dir = fresh('later');
      const dirId = await made('folder', dir);
      const live = await made('file', 'live.md', dir);
      const later = randomUUID();
      const child = randomUUID();
      const named = { id: child, kind: 'file', name: `${dir}-c.md`, parent: dirId, deleted: true };
      for (const how of [
        raw({ ...named, ancestors: [dirId, later] }),
        raw({ ...named, ancestors: [later] }),
        raw({ ...named, ancestors: [] }),
        raw({ ...named, parent: null, ancestors: [later] }),
      ]) {
        expect(await write(how, on())).toBe(GUARD);
      }
      // And one marked deleted by the statement that names the id. The loop's own guard refuses it every
      // change of ancestors and of deleted_at (71-loop-role.sql).
      const marked: Write = (tx) =>
        tx`update nodes set deleted_at = now(), ancestors = ${[dirId, later]}::uuid[] where id = ${live}`;
      expect(await write(marked, on())).toBe(on() === loop ? 'OB403' : GUARD);
      // With its parent's ancestors it is written, and so is the file: nothing names its id.
      expect(await write(raw({ ...named, ancestors: [dirId] }), on())).toBe('written');
      expect(await write(raw({ id: later, kind: 'file', name: `${dir}.md` }), on())).toBe(
        'written',
      );
      expect(await restore(child)).toBe('restored');
      expect(await belowFiles()).toEqual([]);
    },
  );

  it('refuses it while the file is written in a transaction still open beside it', async () => {
    const dir = fresh('beside');
    const dirId = await made('folder', dir);
    const later = randomUUID();
    const ends: string[] = [];
    await inTx(app, async (tx) => {
      await raw({ id: later, kind: 'file', name: `${dir}.md` })(tx);
      ends.push(
        await write(
          raw({
            kind: 'file',
            name: 'c.md',
            parent: dirId,
            ancestors: [dirId, later],
            deleted: true,
          }),
        ),
      );
    });
    expect(ends).toEqual([GUARD]);
    expect(await belowFiles()).toEqual([]);
  });

  it('refuses a row that comes into a workspace where one of its ancestors is a file', async () => {
    const shared = caller;
    const file = randomUUID();
    const row = randomUUID();
    caller = await seed(database.connect('admin'), fresh('elsewhere'));
    try {
      expect(await write(raw({ id: file, kind: 'file', name: 'other.md' }), admin)).toBe('written');
    } finally {
      caller = shared;
    }
    // Here the id names nothing, and the admin is not held to a parent's ancestors.
    const named = raw({ id: row, kind: 'file', name: fresh('comes'), ancestors: [file] });
    expect(await write(named, admin)).toBe('written');
    const comes: Write = (tx) =>
      tx`update nodes c set workspace_id = f.workspace_id, owner_principal_id = f.owner_principal_id
           from nodes f where f.id = ${file} and c.id = ${row}`;
    expect(await write(comes, admin)).toBe(GUARD);
    expect(await write((tx) => tx`delete from nodes where id = ${row}`, admin)).toBe('written');
  });

  it('leaves the owner his own change of ancestors alone, as move_subtree makes it, and the look finds what it wrote', async () => {
    const dir = fresh('owner');
    const dirId = await made('folder', dir);
    const file = await made('file', 'f.md', dir);
    const child = await made('file', 'c.md', dir);
    const named: Write = (tx) =>
      tx`update nodes set ancestors = ${[dirId, file]}::uuid[] where id = ${child}`;
    expect(await write(asOwner(named), admin)).toBe('written');
    expect(await belowFiles()).toEqual([`${child} below ${file}`]);
    const [found] = await admin`select found, nodes from nodes_below_files()`;
    expect(found).toEqual({ found: 1, nodes: `${child} below ${file}` });
    const back: Write = (tx) =>
      tx`update nodes set ancestors = ${[dirId]}::uuid[] where id = ${child}`;
    expect(await write(back, admin)).toBe('written');
    expect(await belowFiles()).toEqual([]);
  });

  it('takes what the application does to a deleted node: a delete, a restore, and a folder moved with one in it', async () => {
    const dir = fresh('kept');
    await made('folder', dir);
    const inner = await made('folder', 'inner', dir);
    const child = await made('file', 'c.md', `${dir}/inner`);
    const gone = await made('file', 'gone.md', `${dir}/inner`, true);
    const deleted: Write = (tx) => tx`update nodes set deleted_at = now() where id = ${child}`;
    expect(await write(deleted)).toBe('written');
    expect(await restore(child)).toBe('restored');
    const moved: Write = (tx) => tx`select move_subtree(${inner}, null, ${`${dir}-inner`})`;
    expect(await write(moved)).toBe('written');
    const below = await admin`select ancestors from nodes where id in (${child}, ${gone})`;
    expect(below.map((row) => row.ancestors)).toEqual([[inner], [inner]]);
    expect(await restore(gone)).toBe('restored');
  });
});

// The security review's second round: move_subtree holds the rows below the folder by locking them pass
// after pass, and above read committed every pass has the transaction's one snapshot. A file committed
// below the folder since then is never seen and keeps the ancestors of the place the folder left: that
// folder can go for good, and a file take its id.
describe('a folder moved in a transaction above read committed', () => {
  it.each(['repeatable read', 'serializable'] as const)(
    'refuses the move in %s, by name, and leaves no node below a file',
    async (isolation) => {
      const old = fresh('old');
      const oldId = await made('folder', old);
      const folder = await made('folder', 'p', old);
      const target = fresh('new');
      const targetId = await made('folder', target);
      const move: Write = (tx) => tx`select move_subtree(${folder}, ${targetId}, 'p')`;
      let lateWritten = '';
      const moved = inTx(
        app,
        async (tx) => {
          await tx`select 1 from nodes limit 1`; // the move's snapshot
          // Another request, read committed: a file below old/p, with the ancestors old/p has now.
          lateWritten = await write(add('file', 'late.md', `${old}/p`));
          await move(tx);
        },
        isolation,
      );
      await expect(moved).rejects.toMatchObject({
        code: '0A000',
        message: `move_subtree needs a read committed transaction: this one is ${isolation}`,
      });
      expect(lateWritten).toBe('written');
      const line = () => admin`select ancestors from nodes where path like ${'%/p/late.md'}
                                  and ${folder} = parent_id`;
      expect(await line()).toEqual([{ ancestors: [oldId, folder] }]);
      // At read committed the move takes the late file along. The folder it left holds nothing then,
      // goes for good, and a file takes its id.
      expect(await write(move)).toBe('written');
      expect(await line()).toEqual([{ ancestors: [targetId, folder] }]);
      expect(await write((tx) => tx`delete from nodes where id = ${oldId}`)).toBe('written');
      expect(await write(raw({ id: oldId, kind: 'file', name: `${old}.md` }))).toBe('written');
      expect(await belowFiles()).toEqual([]);
    },
  );
});

describe('a node put into a folder while the folder is made a file', () => {
  const ROUNDS = 200;
  it(`leaves no node below a file in ${ROUNDS} rounds`, async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < ROUNDS; round++) {
      const isolation: Isolation = round % 2 === 0 ? 'read committed' : 'repeatable read';
      const box = `race-${round}`;
      const name = `loose-${round}.md`;
      await inTx(admin, async (tx) => {
        await add('folder', box)(tx);
        await add('file', name)(tx);
      });
      const child = round % 4 < 2 ? add('file', 'child.md', box) : moveTo(name, box);
      const ends = await Promise.all([
        outcome(inTx(app, child, isolation)),
        outcome(inTx(app, become(box, 'file'), isolation)),
      ]);
      const key = ends.join(', ');
      seen[key] = (seen[key] ?? 0) + 1;
    }
    expect(await belowFiles()).toEqual([]);
    // The node goes in and the change of kind is refused, whichever came first.
    expect(seen).toEqual({ [`written, ${GUARD}`]: ROUNDS });
  });

  it.each(['read committed', 'repeatable read'] as const)(
    'holds in either order, with the first still open when the second writes (%s)',
    async (isolation) => {
      const box = `held-${isolation.replace(' ', '-')}`;
      expect(await write(add('folder', box))).toBe('written');
      // Both have taken their snapshot, and neither sees what the other writes.
      const first = inTx(
        app,
        async (tx) => {
          await add('file', 'child.md', box)(tx);
          expect(await outcome(inTx(admin, become(box, 'file'), isolation))).toBe(GUARD);
        },
        isolation,
      );
      expect(await outcome(first)).toBe('written');
      const refused = inTx(
        app,
        async (tx) => {
          await tx`select 1 from nodes limit 1`;
          expect(await outcome(inTx(admin, add('file', 'later.md', box), isolation))).toBe(
            'written',
          );
          await become(box, 'file')(tx);
        },
        isolation,
      );
      expect(await outcome(refused)).toBe(GUARD);
      expect(await belowFiles()).toEqual([]);
    },
  );
});

describe('a database that has a node below a file already', () => {
  let old: TestDatabase;
  let rows: Sql;
  beforeAll(async () => {
    old = await createTestDatabase();
    rows = old.connect('admin').$client;
    // As before 442: no guard, and the files of sql/ to run again.
    await rows.unsafe(`drop trigger nodes_nothing_below_file_insert on nodes;
      drop trigger nodes_nothing_below_file_update on nodes;
      drop trigger nodes_line_guard_insert on nodes;
      drop trigger nodes_line_guard_update on nodes;
      drop function nodes_nothing_below_file();
      drop function nodes_line_guard();
      drop function nodes_below_files(integer);
      update onebrain_deploy.sql_files set hash = 'before 442'`);
    const shared = caller;
    caller = await seed(old.connect('admin'), 'secret-workspace');
    for (const how of [
      add('file', 'secret-file.md'),
      add('file', 'secret-child.md', 'secret-file.md'),
      add('folder', 'secret-folder', 'secret-file.md'),
      // Two levels down, in a folder: its parent is no file, and the set goes by the ancestors.
      add('file', 'secret-deep.md', 'secret-file.md/secret-folder', true),
    ]) {
      expect(await outcome(inTx(rows, how))).toBe('written');
    }
    return () => {
      caller = shared;
    };
  });
  afterAll(() => old?.drop());

  it('is migrated, with the guard on and each such node in the log by id alone', async () => {
    const broken = await belowFiles(rows);
    expect(broken).toHaveLength(3);
    const [file] = await rows`select id from nodes where path = 'secret-file.md'`;
    expect(broken.every((line) => line.endsWith(` below ${file?.id}`))).toBe(true);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([
        ['Nodes that lie below a file: 3', { detail: broken.join(', ') }],
      ]);
      expect(JSON.stringify([...warned.mock.calls, ...said.mock.calls])).not.toContain('secret');
    } finally {
      warned.mockRestore();
      said.mockRestore();
    }
    // Nothing it found is changed, and nothing is added to it.
    expect(await belowFiles(rows)).toEqual(broken);
    for (const parent of ['secret-file.md', 'secret-file.md/secret-folder']) {
      expect(await outcome(inTx(rows, add('file', 'new.md', parent)))).toBe(GUARD);
    }
    // Each can still be renamed, restored, moved out and deleted.
    for (const how of [
      (tx) =>
        tx`update nodes set name = 'b.md', path = 'secret-file.md/b.md' where name = 'secret-child.md'`,
      (tx) => tx`update nodes set deleted_at = null where name = 'secret-deep.md'`,
      (tx) =>
        tx`update nodes set parent_id = null, path = name, ancestors = '{}' where name = 'b.md'`,
      (tx) => tx`delete from nodes where path like 'secret-file.md/secret-folder%'`,
    ] as Write[]) {
      expect(await outcome(inTx(rows, how))).toBe('written');
    }
    expect(await belowFiles(rows)).toEqual([]);
  });

  it('names the rows a restore brought back on the next run, which runs no file of sql/', async () => {
    // As deploy/backup.sh loads a dump: with the triggers off, so the guard sees none of its rows.
    // Turning one trigger off takes the table's owner, not a superuser, so this runs in CI's job
    // without one too, where session_replication_role is refused.
    const loaded: Write = async (tx) => {
      await tx`alter table nodes disable trigger nodes_nothing_below_file_insert`;
      await add('file', 'secret-restored.md', 'secret-file.md')(tx);
      await tx`alter table nodes enable trigger nodes_nothing_below_file_insert`;
    };
    expect(await outcome(inTx(rows, loaded))).toBe('written');
    const broken = await belowFiles(rows);
    expect(broken).toHaveLength(1);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      await runMigrations(old.url);
      expect(said.mock.calls.map(([message]) => message)).toContain(
        'The sql/ files are the ones this database already has; not running them again',
      );
      expect(warned.mock.calls).toEqual([
        ['Nodes that lie below a file: 1', { detail: broken.join(', ') }],
      ]);
      expect(JSON.stringify([...warned.mock.calls, ...said.mock.calls])).not.toContain('secret');
      await rows`delete from nodes where name = 'secret-restored.md'`;
      warned.mockClear();
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([]);
    } finally {
      warned.mockRestore();
      said.mockRestore();
    }
  });

  it('is migrated with a row whose ancestors are an array of arrays: the look counts it and names it to repair', async () => {
    // The owner's change of ancestors alone is not looked at, and a restore's rows are not either. One
    // such row lies below a file and one in a folder.
    const [file] = await rows`select id from nodes where path = 'secret-file.md'`;
    const loaded: Write = async (tx) => {
      await tx`alter table nodes disable trigger nodes_nothing_below_file_insert`;
      await add('file', 'secret-under.md', 'secret-file.md')(tx);
      await tx`alter table nodes enable trigger nodes_nothing_below_file_insert`;
      await add('folder', 'secret-dir')(tx);
      await add('file', 'secret-in.md', 'secret-dir')(tx);
    };
    expect(await outcome(inTx(rows, loaded))).toBe('written');
    const nested: Write = (tx) =>
      tx`update nodes set ancestors = array[ancestors] where name in ('secret-under.md', 'secret-in.md')`;
    expect(await outcome(inTx(rows, asOwner(nested)))).toBe('written');
    const odd = await rows`select id, array_ndims(ancestors) as dims from nodes
                            where name in ('secret-under.md', 'secret-in.md') order by id`;
    expect(odd.map((row) => row.dims)).toEqual([2, 2]);
    const [under] = await rows`select id from nodes where name = 'secret-under.md'`;
    const below = { found: 1, nodes: `${under?.id} below ${file?.id}` };
    const repair = { found: 2, nodes: odd.map((row) => row.id).join(', ') };
    expect(await rows`select found, nodes from nodes_below_files()`).toEqual([below]);
    expect(await rows`select found, nodes from nodes_ancestors_to_repair()`).toEqual([repair]);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([
        ['Nodes that lie below a file: 1', { detail: below.nodes }],
        ['Nodes whose ancestors are not a list of ids, to repair: 2', { detail: repair.nodes }],
      ]);
      expect(JSON.stringify([...warned.mock.calls, ...said.mock.calls])).not.toContain('secret');
      // Repaired as 442's header says, each row from its parent's, and the file moved out: both are quiet.
      const repaired: Write = (tx) =>
        tx`update nodes c set ancestors = p.ancestors || p.id from nodes p
            where p.id = c.parent_id and array_ndims(c.ancestors) > 1`;
      expect(await outcome(inTx(rows, asOwner(repaired)))).toBe('written');
      await rows`delete from nodes where name = 'secret-under.md'`;
      warned.mockClear();
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([]);
    } finally {
      warned.mockRestore();
      said.mockRestore();
    }
  });

  it('goes on when the look itself fails, and says so: a look stops no deploy', async () => {
    // A look that fails whatever the rows are, and the files of sql/ not run again, so it stays.
    await rows.unsafe(`create or replace function nodes_below_files(p_limit integer default 100)
      returns table (found integer, nodes text)
      language sql stable set search_path = public, pg_temp as $$
        select 1 / (p_limit - 100), 'secret'::text
      $$`);
    await expect(rows`select found from nodes_below_files()`).rejects.toMatchObject({
      code: '22012',
    });
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([
        ['The look for nodes below a file failed; the deploy goes on', { code: '22012' }],
      ]);
      // The files run again put the look back.
      await rows`update onebrain_deploy.sql_files set hash = 'a failing look'`;
      warned.mockClear();
      await runMigrations(old.url);
      expect(warned.mock.calls).toEqual([]);
      expect(await rows`select found, nodes from nodes_below_files()`).toEqual([
        { found: 0, nodes: null },
      ]);
      // And move_subtree, which 102 made again, has 442's check again, once: it reads the level twice.
      const [move] = await rows`select prosrc from pg_proc where proname = 'move_subtree'`;
      expect(move?.prosrc.split("current_setting('transaction_isolation')")).toHaveLength(3);
    } finally {
      warned.mockRestore();
    }
  });
});
