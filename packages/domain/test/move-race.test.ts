// Web wiring, task 08b (DEV-12104): a write that races a folder move or a folder delete. A node's
// path and ancestors decide who reads it, and a writer builds them from a parent it read without
// a lock. So the loser of the race is refused (nodes_parent_guard, 102-node-parent-guard.sql)
// and every live node agrees with its parent afterwards (brokenNodes, ./tree-invariant.ts).
//
// Every race here is ordered by locks, never by sleeping. The call that goes first runs up to its
// audit event, the last statement of its transaction, and stops there because another connection
// holds the workspace's audit lock: its row locks are held and nothing is committed. Then the
// second call starts, and the test waits until Postgres shows it waiting too, before it lets
// both finish.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, type Sql, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { LocalKeyStore } from '../src/crypto/index.ts';
import { busyError, DomainError, fromDatabaseError, pgErrorCode } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { publishSkill } from '../src/skills/publish.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { createFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { skillMd } from './skills/fixture.ts';
import { brokenNodes, hold, holdAudit, holdNode, untilWaiting } from './tree-invariant.ts';

const FOLDER_CHANGED = 'That folder was moved or deleted while you were saving. Try again.';
// Waiting for a row another transaction holds shows as its transaction id, or as the row itself
// when a third one is already in line.
const ROW = expect.stringMatching(/^(transactionid|tuple)$/);

let database: TestDatabase;
let admin: Sql;
let ctx: Ctx;
let second: Ctx; // its own pool, for the test that runs four calls at once
let workspaceId: string;
let owner: Caller;
let a: Caller;

/** The same caller on a request of its own, so its audit events can be counted. */
const call = (caller: Caller): Caller => ({ ...caller, requestId: randomUUID() });
const write = (path: string, by: Caller = owner, on: Ctx = ctx, body = `body of ${path}`) =>
  putFile(on, by, { path, body, baseVersion: 0 });
const move = (path: string, to: string, on: Ctx = ctx) => moveNode(on, owner, { path, to });
const reads = (by: Caller, path: string) =>
  getFile(ctx, by, { path }).then(
    () => true,
    () => false,
  );
type Row = { id: string; path: string; kind: string; ancestors: string[] };
/** The live shared rows at a path and under it, lowest id first: the order a move locks them in. */
const liveUnder = async (path: string) => {
  const rows = await admin<Row[]>`
    select id, path, kind, ancestors from nodes
     where workspace_id = ${workspaceId} and deleted_at is null
       and (path = ${path} or path like ${`${path}/%`})
     order by id`;
  return rows.map((row) => ({ ...row }));
};
const rowAt = async (path: string) => (await liveUnder(path)).find((row) => row.path === path);
const eventsOf = async (caller: Caller) => {
  const [found] = await admin`
    select count(*)::int as n from audit_events where request_id = ${caller.requestId}`;
  return found?.n as number;
};

/** What a rejected call would answer: the domain's own code, or the one the API maps a database error to. */
const codeOf = (reason: unknown): string =>
  reason instanceof DomainError
    ? reason.code
    : (busyError(reason)?.code ??
      fromDatabaseError(reason)?.code ??
      pgErrorCode(reason) ??
      'error');
const refusedAs = (settled: PromiseSettledResult<unknown>) =>
  settled.status === 'rejected'
    ? {
        sqlstate: pgErrorCode(settled.reason),
        code: codeOf(settled.reason),
        message: (fromDatabaseError(settled.reason) ?? (settled.reason as Error)).message,
      }
    : 'not refused';
const FOLDER_CHANGED_REFUSAL = { sqlstate: 'OB409', code: 'conflict', message: FOLDER_CHANGED };

/**
 * `first` runs up to its audit event and stops there. Then `then` starts, and both finish once
 * it waits too. `waits` is what the two waited for, sorted: 'advisory' is the audit lock, and
 * 'transactionid' or 'tuple' a row the other one holds.
 */
async function race(first: () => Promise<unknown>, then: () => Promise<unknown>) {
  const audit = await holdAudit(admin, workspaceId);
  const one = first();
  one.catch(() => {});
  let two: Promise<unknown> = Promise.resolve();
  let waits: string[] = [];
  try {
    await untilWaiting(admin, 1);
    two = then();
    two.catch(() => {});
    waits = await untilWaiting(admin, 2);
  } finally {
    await audit.release();
  }
  const [went, came] = await Promise.allSettled([one, two]);
  return { waits, went, came };
}

let round = 0;
/**
 * A tree of its own for one test, under a top folder nobody else uses:
 *   <top>/box           open, with in.md, the folders s1 to s4 and a skill
 *   <top>/vault         restricted: a@test, an editor, reads nothing in it
 *   <top>/loose.md      a file beside them
 */
async function tree() {
  round += 1;
  const top = `t${round}`;
  const skill = `skill-${round}`;
  await createFolder(ctx, owner, { path: `${top}/vault`, access: 'restricted' });
  await write(`${top}/box/in.md`);
  for (const name of ['s1', 's2', 's3', 's4']) {
    await createFolder(ctx, owner, { path: `${top}/box/${name}` });
  }
  await write(`${top}/box/${skill}/SKILL.md`, owner, ctx, skillMd(skill));
  await write(`${top}/loose.md`);
  return { top, box: `${top}/box`, vault: `${top}/vault`, moved: `${top}/vault/box`, skill };
}
type Tree = Awaited<ReturnType<typeof tree>>;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'admin@test',
    workspace: 'kenso',
  });
  workspaceId = made.workspaceId as string;
  owner = testCaller({ principalId: made.ownerPrincipalId, workspaceId, email: 'admin@test' });
  const [row] = await admin`
    with p as (insert into principals (kind, display_name, email) values ('user', 'a@test', 'a@test') returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${workspaceId}, p.id, 'editor' from p returning principal_id`;
  a = testCaller({ principalId: row?.principal_id, workspaceId, role: 'editor', email: 'a@test' });
  const pool = (db: Db): Ctx => ({
    db,
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  });
  ctx = pool(database.connect('app'));
  second = pool(database.connect('app'));
});
afterAll(() => database?.drop());

// What each writer does while <top>/box is on its way somewhere else.
const writers: [string, (t: Tree, by: Caller) => Promise<unknown>, (t: Tree) => string][] = [
  ['a new file (PUT files)', (t, by) => write(`${t.box}/new.md`, by), () => 'new.md'],
  [
    'a new folder (POST folders)',
    (t, by) => createFolder(ctx, by, { path: `${t.box}/made` }),
    () => 'made',
  ],
  [
    'a new file in folders that do not exist yet (ensureFolder)',
    (t, by) => write(`${t.box}/deep/er/new.md`, by),
    () => 'deep',
  ],
  [
    'a new file in a skill',
    (t, by) => write(`${t.box}/${t.skill}/extra.md`, by),
    (t) => `${t.skill}/extra.md`,
  ],
  [
    'a file published into a skill (PUT skills/{name}/files)',
    (t, by) =>
      publishSkill(ctx, by, {
        name: t.skill,
        mode: 'publish',
        files: [{ path: 'published.md', body: 'Published', baseVersion: 0 }],
      }),
    (t) => `${t.skill}/published.md`,
  ],
];

describe('a write into a folder that is being moved', () => {
  it.each(writers)(
    '%s waits for the move, is refused with 409 and writes nothing',
    async (_n, run, made) => {
      const t = await tree();
      const by = call(a);
      const { waits, went, came } = await race(
        () => move(t.box, t.moved),
        () => run(t, by),
      );
      expect(waits).toEqual(['advisory', ROW]);
      expect(went.status).toBe('fulfilled');
      expect(refusedAs(came)).toEqual(FOLDER_CHANGED_REFUSAL);
      // Nothing at the old place, nothing at the new one, no event, and the tree is sound.
      expect(await liveUnder(`${t.box}`)).toEqual([]);
      expect(await rowAt(`${t.moved}/${made(t)}`)).toBeUndefined();
      expect(await eventsOf(by)).toBe(0);
      expect(await brokenNodes(admin, workspaceId)).toEqual([]);
      // The folder went under a restricted one: an editor reads nothing in it any more.
      expect(await reads(a, `${t.moved}/in.md`)).toBe(false);
      expect(await reads(owner, `${t.moved}/in.md`)).toBe(true);
    },
  );

  it('a file moved into it is refused by the move itself, as before', async () => {
    const t = await tree();
    const { waits, went, came } = await race(
      () => move(t.box, t.moved),
      () => move(`${t.top}/loose.md`, `${t.box}/loose.md`),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect(went.status).toBe('fulfilled');
    expect(refusedAs(came)).toMatchObject({
      code: 'not_found',
      message: 'The folder to move into was not found',
    });
    expect((await rowAt(`${t.top}/loose.md`))?.ancestors).toHaveLength(1);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  it('a file renamed inside it is refused by the move itself, as before', async () => {
    const t = await tree();
    const { waits, went, came } = await race(
      () => move(t.box, t.moved),
      () => move(`${t.box}/in.md`, `${t.box}/renamed.md`),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect(went.status).toBe('fulfilled');
    expect(refusedAs(came)).toMatchObject({ code: 'not_found', message: 'Not found' });
    expect(await rowAt(`${t.moved}/in.md`)).toBeDefined();
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  // The two above never reach the trigger: moveNode locks and checks first. These do, as any
  // writer that skipped those checks would.
  it('SQL as the API role that puts a file into it from a stale read is refused', async () => {
    const t = await tree();
    const box = (await rowAt(t.box)) as Row;
    const loose = (await rowAt(`${t.top}/loose.md`)) as Row;
    const { waits, went, came } = await race(
      () => move(t.box, t.moved),
      () =>
        withPrincipal(ctx.db, owner, (tx) =>
          tx.execute(sql`
            update nodes set parent_id = ${box.id}, path = ${`${t.box}/loose.md`},
                   ancestors = ${`{${[...box.ancestors, box.id].join(',')}}`}::uuid[]
             where id = ${loose.id}`),
        ),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect(went.status).toBe('fulfilled');
    expect(refusedAs(came)).toEqual(FOLDER_CHANGED_REFUSAL);
    expect((await rowAt(`${t.top}/loose.md`))?.id).toBe(loose.id);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  it('SQL as the API role that renames a file in it from a stale read is refused', async () => {
    const t = await tree();
    const file = (await rowAt(`${t.box}/in.md`)) as Row;
    const { waits, went, came } = await race(
      () => move(t.box, t.moved),
      () =>
        withPrincipal(ctx.db, owner, (tx) =>
          tx.execute(sql`
            update nodes set name = 'renamed.md', path = ${`${t.box}/renamed.md`}
             where id = ${file.id}`),
        ),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect(went.status).toBe('fulfilled');
    expect(refusedAs(came)).toEqual(FOLDER_CHANGED_REFUSAL);
    expect((await rowAt(`${t.moved}/in.md`))?.id).toBe(file.id);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  it('a file written first goes with the folder: the move waits for it', async () => {
    const t = await tree();
    const before = (await liveUnder(t.box)).length;
    const { waits, went, came } = await race(
      () => write(`${t.box}/new.md`, a),
      () => move(t.box, t.moved),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect(went.status).toBe('fulfilled');
    expect(came.status === 'fulfilled' && came.value).toMatchObject({ moved: before + 1 });
    expect(await liveUnder(t.box)).toEqual([]);
    expect(await rowAt(`${t.moved}/new.md`)).toBeDefined();
    expect(await reads(a, `${t.moved}/new.md`)).toBe(false);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });
});

describe('a write into a folder that is being deleted', () => {
  it.each(writers.slice(0, 3))(
    '%s waits for the delete, is refused with 409 and writes nothing',
    async (_n, run) => {
      const t = await tree();
      const by = call(a);
      const { waits, went, came } = await race(
        () => deleteNode(ctx, owner, { path: t.box }),
        () => run(t, by),
      );
      expect(waits).toEqual(['advisory', ROW]);
      expect(went.status).toBe('fulfilled');
      expect(refusedAs(came)).toEqual(FOLDER_CHANGED_REFUSAL);
      expect(await liveUnder(t.box)).toEqual([]);
      expect(await eventsOf(by)).toBe(0);
      expect(await brokenNodes(admin, workspaceId)).toEqual([]);
    },
  );

  it('a file written first is deleted with the folder: the delete waits for it', async () => {
    const t = await tree();
    const { waits, went, came } = await race(
      () => write(`${t.box}/new.md`, a),
      () => deleteNode(ctx, owner, { path: t.box }),
    );
    expect(waits).toEqual(['advisory', ROW]);
    expect([went.status, came.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await liveUnder(t.box)).toEqual([]);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });
});

// A move or a delete locks every row under the folder before it changes one. A folder made while
// it waits for those locks is not among them, and a file written into that new folder locks only
// the new folder. So it locks again until it finds nothing new.
describe('a folder made under it while a move or a delete waits for its locks', () => {
  const kinds: [string, (t: Tree) => Promise<unknown>][] = [
    ['move', (t) => move(t.box, t.moved)],
    ['delete', (t) => deleteNode(ctx, owner, { path: t.box })],
  ];
  it.each(kinds)('a file written into that folder goes with the %s', async (kind, run) => {
    const t = await tree();
    // The row it stops at is the lowest id under the folder, so no other row there is locked yet.
    const [stop, ...later] = (await liveUnder(t.box)).filter((row) => row.path !== t.box);
    const folder = later.find((row) => row.kind === 'folder') as Row;
    const held = await holdNode(admin, (stop as Row).id);
    const changing = run(t);
    changing.catch(() => {});
    let waits: string[] = [];
    let writing: Promise<unknown> = Promise.resolve();
    let audit = { release: async () => {} };
    try {
      await untilWaiting(admin, 1);
      await createFolder(ctx, owner, { path: `${folder.path}/late` });
      audit = await holdAudit(admin, workspaceId);
      writing = write(`${folder.path}/late/file.md`, a);
      writing.catch(() => {});
      await untilWaiting(admin, 2);
      await held.release();
      waits = await untilWaiting(admin, 2);
    } finally {
      await held.release();
      await audit.release();
    }
    const [changed, written] = await Promise.allSettled([changing, writing]);
    // It waits for the writer's row, not for the audit lock at the end of its own work.
    expect(waits).toEqual(['advisory', ROW]);
    expect([changed.status, written.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await liveUnder(t.box)).toEqual([]);
    const late = `${t.moved}/${folder.path.slice(t.box.length + 1)}/late/file.md`;
    expect((await rowAt(late)) !== undefined).toBe(kind === 'move');
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });
});

describe('two folders moved into each other while a file is written into each', () => {
  it('never deadlock: one move wins, and the tree is sound, 12 times', async () => {
    for (let n = 0; n < 12; n++) {
      const top = `pair${n}`;
      await write(`${top}/a/in.md`);
      await write(`${top}/b/in.md`);
      const calls = [
        () => move(`${top}/a`, `${top}/b/a`),
        () => write(`${top}/b/new.md`, a, second),
        () => move(`${top}/b`, `${top}/a/b`, second),
        () => write(`${top}/a/new.md`, a),
      ];
      // A different one starts first each time.
      const order = calls.map((_, at) => (at + n) % calls.length);
      const settled: PromiseSettledResult<unknown>[] = [];
      await Promise.all(
        order.map(async (at) => {
          [settled[at]] = await Promise.allSettled([(calls[at] as () => Promise<unknown>)()]);
        }),
      );
      const codes = settled.map((one) => (one.status === 'fulfilled' ? 'ok' : codeOf(one.reason)));
      const label = `round ${n}: ${codes.join(', ')}`;
      // A deadlock would be 'busy' (40P01). A refusal is one of ours.
      for (const code of codes) expect(['ok', 'not_found', 'conflict'], label).toContain(code);
      expect(
        [codes[0], codes[2]].filter((code) => code === 'ok'),
        label,
      ).toHaveLength(1);
      expect(await brokenNodes(admin, workspaceId), label).toEqual([]);
    }
  }, 120_000);
});

describe('with nothing in the way', () => {
  it('two writers into one folder do not wait for each other, and both write', async () => {
    const t = await tree();
    const { waits, went, came } = await race(
      () => write(`${t.box}/one.md`, a),
      () => write(`${t.box}/two.md`, owner),
    );
    // Both stop at their audit event: neither waited for a row.
    expect(waits).toEqual(['advisory', 'advisory']);
    expect([went.status, came.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await rowAt(`${t.box}/one.md`)).toBeDefined();
    expect(await rowAt(`${t.box}/two.md`)).toBeDefined();
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  it('a move and a delete do what they did', async () => {
    const t = await tree();
    const rows = (await liveUnder(t.box)).length;
    expect((await move(t.box, t.moved)).moved).toBe(rows);
    expect(await liveUnder(t.moved)).toHaveLength(rows);
    await deleteNode(ctx, owner, { path: t.moved });
    expect(await liveUnder(t.moved)).toEqual([]);
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });
});

describe('nodes_parent_guard, for SQL as the API role', () => {
  const insert = (values: {
    parent: Row | null;
    name: string;
    path: string;
    ancestors: string[];
  }) =>
    withPrincipal(ctx.db, owner, (tx) =>
      tx.execute(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id)
        values (${workspaceId}, ${values.parent?.id ?? null}, 'file', ${values.name}, ${values.path},
                ${`{${values.ancestors.join(',')}}`}::uuid[], ${owner.principalId})`),
    ).then(
      () => 'written',
      (error) => pgErrorCode(error),
    );

  it('refuses a row that does not follow its parent, and takes one that does', async () => {
    const t = await tree();
    const box = (await rowAt(t.box)) as Row;
    const line = [...box.ancestors, box.id];
    const under = (name: string) => ({
      parent: box,
      name,
      path: `${t.box}/${name}`,
      ancestors: line,
    });
    expect(await insert({ ...under('x1.md'), path: `${t.vault}/x1.md` })).toBe('OB409');
    expect(await insert({ ...under('x2.md'), path: `${t.box}/other.md` })).toBe('OB409');
    expect(await insert({ ...under('x3.md'), ancestors: box.ancestors })).toBe('OB409');
    expect(await insert({ ...under('x4.md'), ancestors: [...line, box.id] })).toBe('OB409');
    expect(
      await insert({ parent: null, name: 'x5.md', path: `${t.top}/x5.md`, ancestors: [] }),
    ).toBe('OB409');
    expect(await insert({ parent: null, name: 'x6.md', path: 'x6.md', ancestors: [box.id] })).toBe(
      'OB409',
    );
    expect(await insert(under('fine.md'))).toBe('written');
    expect(
      await insert({
        parent: null,
        name: `top-${round}.md`,
        path: `top-${round}.md`,
        ancestors: [],
      }),
    ).toBe('written');
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });

  it('a row under a folder deleted earlier is refused by row-level security before it', async () => {
    const t = await tree();
    const box = (await rowAt(t.box)) as Row;
    await deleteNode(ctx, owner, { path: t.box });
    const values = { parent: box, name: 'x.md', path: `${t.box}/x.md` };
    // The policy cannot see a delete that has not committed yet: that one is the trigger's, above.
    expect(await insert({ ...values, ancestors: [...box.ancestors, box.id] })).toBe('42501');
    expect(await brokenNodes(admin, workspaceId)).toEqual([]);
  });
});

// A deploy runs every sql/ file in one transaction as onebrain_owner (packages/db/src/migrate.ts).
describe('102-node-parent-guard.sql on a database that is being written', () => {
  const file = readFileSync(
    new URL('../../db/sql/102-node-parent-guard.sql', import.meta.url),
    'utf8',
  );
  const run = () =>
    admin.begin(async (tx) => {
      await tx.unsafe("set local role onebrain_owner; set local lock_timeout = '20s'");
      await tx.unsafe(file);
      const [after] = await tx.unsafe('show lock_timeout');
      return after?.lock_timeout as string;
    });

  it('gives up after its own three seconds while a write is open, and runs again afterwards', async () => {
    const t = await tree();
    const box = (await rowAt(t.box)) as Row;
    // An open transaction that wrote a node: what an import holds while it runs.
    const write = () =>
      hold(admin, (tx) => tx`update nodes set updated_at = updated_at where id = ${box.id}`);
    const runWhile = async (writer: Awaited<ReturnType<typeof write>>) => {
      try {
        return await run().then(
          () => 'ran',
          (error) => pgErrorCode(error),
        );
      } finally {
        await writer.release();
      }
    };
    // Its triggers are there as it states them: it takes no lock on nodes, and runs (DEV-14240).
    expect(await runWhile(await write())).toBe('ran');
    // A trigger it must make again needs the table's lock, which the write holds up.
    await admin.unsafe('drop trigger nodes_parent_guard_update on nodes');
    const started = Date.now();
    const code = await runWhile(await write());
    expect(code).toBe('55P03'); // lock_not_available: the run starts over (migrate.ts)
    expect(Date.now() - started).toBeLessThan(15_000);
    // With nothing in the way it runs, as often as it is run, and leaves the run's own wait.
    expect(await run()).toBe('20s');
    expect(await run()).toBe('20s');
    // Still on guard: a row that does not follow its parent is refused.
    const stale = await withPrincipal(ctx.db, owner, (tx) =>
      tx.execute(sql`
        update nodes set path = ${`${t.vault}/in.md`} where path = ${`${t.box}/in.md`}
           and workspace_id = ${workspaceId}`),
    ).then(
      () => 'written',
      (error) => pgErrorCode(error),
    );
    expect(stale).toBe('OB409');
  });
});
