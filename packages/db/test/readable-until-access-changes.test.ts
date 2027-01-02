// DEV-35560, packages/db/sql/440-readable-until-access-changes.sql: the caller's readable folders
// are kept until a transaction that changed nodes, grants, group_members or workspace_members
// commits, for the next statement of the request and for every other connection, where
// 342-readable-after-write.sql worked them out again after anybody's commit. Who reads what, and
// from which statement on, is as before: every change to access below is made by another
// transaction in the middle of a request, or between two, and holds for the next statement. What
// is new is the count: one computation for a caller where there was one for each statement.
// What a set is worked out from, and that its name says all of it: readable-kept.test.ts. Every
// read against 342's function, over thousands of orders of writes and reads: readable-differential.test.ts.
// A new file or folder is no such change since 442-readable-new-nodes.sql (DEV-35179), and no time ends
// a set: readable-new-nodes.test.ts.
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  runMigrations,
  type Sql,
  type Tx,
  withPrincipal,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Db; // onebrain_app
let ws = '';
let owner = ''; // an admin of the workspace: owns the nodes
let team = ''; // a group of the manager's
const who: Record<string, Caller> = {};
const node: Record<string, string> = {};
const folders: string[] = [];
const at = (path: string) => node[path] ?? 'missing node';

function caller(principalId: string, role: Caller['role']): Caller {
  return {
    principalId,
    kind: 'user',
    displayName: 'Test',
    email: null,
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role,
    ownerPrincipalId: null,
    actsAs: principalId,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
    requestId: randomUUID(),
  };
}

async function addNode(path: string, restricted = false) {
  const parts = path.split('/');
  const ancestors = parts.slice(0, -1).map((_, i) => at(parts.slice(0, i + 1).join('/')));
  const file = path.endsWith('.md');
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version)
    values (${ws}, ${ancestors.at(-1) ?? null}, ${file ? 'file' : 'folder'}, ${parts.at(-1) ?? path}, ${path},
            ${`{${ancestors.join(',')}}`}::uuid[], ${owner}, 'workspace', ${file ? null : restricted ? 'restricted' : 'open'},
            ${file ? null : 'inherit'}, ${file ? 1 : null})
    returning id`;
  node[path] = row?.id;
  if (file) {
    await seed`
      insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
      values (${ws}, ${row?.id}, 1, '\\x00'::bytea, 'h', 'create', ${owner}, 'rest', 1)`;
  }
}

const GRANTS = [
  ['ops', 'principal', 'viewer', 'view'],
  ['ops', 'principal', 'writer', 'edit'],
  ['ops', 'principal', 'manager', 'manage'],
  ['deals', 'group', 'team', 'view'],
] as const;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app');
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await seed`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`;
  ws = workspace?.id;
  const person = async (name: string, role: 'admin' | 'editor' | 'viewer') => {
    const [row] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    who[name] = caller(row?.id, role);
    return row?.id as string;
  };
  owner = await person('admin', 'admin');
  await person('viewer', 'viewer');
  await person('writer', 'viewer');
  await person('manager', 'viewer');
  const [group] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`;
  team = group?.id;
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('ops', true);
  await addNode('ops/runbook.md');
  await addNode('deals', true);
  await addNode('deals/one.md');
  await addNode('vault', true); // restricted, and nobody has a grant on it
  // Every computation of the set counts itself in test.computed, for the transaction.
  await seed`alter function readable_node_ids_now() rename to readable_node_ids_counted`;
  await seed.unsafe(`
    create function readable_node_ids_now() returns uuid[]
    language plpgsql stable security definer set search_path = public, pg_temp as $$
    begin
      perform set_config('test.computed',
        (coalesce(nullif(current_setting('test.computed', true), ''), '0')::int + 1)::text, true);
      return readable_node_ids_counted();
    end $$`);
  await seed`alter function readable_node_ids_now() owner to onebrain_owner`;
  await seed`revoke execute on function readable_node_ids_now() from public`;
});
afterAll(async () => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  await database?.drop();
});
// Every test starts from the same access, whatever the one before it changed or left half done.
beforeEach(async () => {
  await seed`delete from readable_kept`;
  await seed`delete from grants where workspace_id = ${ws}`;
  await seed`delete from group_members where workspace_id = ${ws}`;
  await seed`delete from groups where workspace_id = ${ws} and id <> ${team}`;
  await seed`delete from nodes where workspace_id = ${ws} and name = 'new.md'`;
  await seed`
    update nodes set parent_id = case when id = ${at('notes')} then null else parent_id end,
           ancestors = ancestors[2:], path = substr(path, 7)
     where workspace_id = ${ws} and path like 'vault/%'`;
  await seed`
    update nodes set deleted_at = null,
           access = case when path in ('ops', 'deals', 'vault') then 'restricted' when kind = 'folder' then 'open' end
     where workspace_id = ${ws}`;
  await seed`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${ws}, ${viewer().principalId}, 'viewer') on conflict do nothing`;
  await seed`
    insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${viewer().principalId})`;
  for (const [path, kind, grantee, role] of GRANTS) {
    await seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${ws}, ${at(path)}, ${kind}, ${kind === 'group' ? team : (who[grantee]?.principalId as string)}, ${role})`;
  }
});

const NOTES = ['notes', 'notes/team.md'];
const OPS = ['ops', 'ops/runbook.md'];
const DEALS = ['deals', 'deals/one.md'];
const ALL = [...NOTES, ...OPS, ...DEALS].sort();
const sorted = (...paths: string[][]) => paths.flat().sort();
const TABLES = ['nodes', 'grants', 'group_members', 'workspace_members'];

/** The paths the caller reads now: one statement behind the policy on nodes. */
const paths = async (tx: Tx) =>
  (await tx.execute<{ path: string }>(sql`select path from nodes order by path`)).map(
    (row) => row.path,
  );
/** The computations of the set in this transaction since the last call. */
async function computed(tx: Tx): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n,
           set_config('test.computed', '0', true)`);
  return row?.n as number;
}
/** What the caller reads and how often the set was computed for it. */
const read = async (tx: Tx) => ({ paths: await paths(tx), computed: await computed(tx) });
/** Another transaction commits and changes nothing about access: a new snapshot for everybody. */
const commitBeside = () => seed`select pg_current_xact_id()`;
const viewer = () => who.viewer as Caller;
const takeBack = (path: string, grantee: string, tx: Sql | postgres.TransactionSql = seed) =>
  tx`delete from grants where node_id = ${at(path)} and grantee_id = ${who[grantee]?.principalId as string}`;
const give = (path: string, grantee: string, role: string) => seed`
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  values (${ws}, ${at(path)}, 'principal', ${who[grantee]?.principalId as string}, ${role})`;
const leaveTeam = (tx: Sql | postgres.TransactionSql = seed) =>
  tx`delete from group_members where group_id = ${team} and principal_id = ${viewer().principalId}`;
/** The rows of access_changes, as the admin sees them. */
const changes = async () =>
  (await seed`select seq from access_changes order by seq`).map((row) => String(row.seq));

/**
 * A transaction of the admin's that has made `change` and stays open. The answer commits it, or
 * rolls it back.
 */
async function inFlight(
  change: (tx: postgres.TransactionSql) => Promise<unknown>,
  options = '',
): Promise<(end?: 'commit' | 'rollback') => Promise<void>> {
  let release: (end: 'commit' | 'rollback') => void = () => {};
  const held = new Promise<'commit' | 'rollback'>((resolve) => {
    release = resolve;
  });
  let made = () => {};
  let failed: (error: unknown) => void = () => {};
  const changed = new Promise<void>((resolve, reject) => {
    made = resolve;
    failed = reject;
  });
  const ROLLED_BACK = new Error('rolled back on purpose');
  const done = seed
    .begin(options, async (tx) => {
      await change(tx);
      made();
      if ((await held) === 'rollback') throw ROLLED_BACK;
    })
    .catch((error) => {
      failed(error);
      if (error !== ROLLED_BACK) throw error;
    });
  done.catch(() => {}); // awaited by whoever ends it
  const end = async (how: 'commit' | 'rollback' = 'commit') => {
    stillOpen.delete(end);
    release(how);
    await done;
  };
  stillOpen.add(end);
  await changed;
  return end;
}
/** The transactions inFlight() opened that no test has ended: a failed test leaves its own behind. */
const stillOpen = new Set<(end: 'rollback') => Promise<void>>();
afterEach(async () => {
  for (const end of [...stillOpen]) await end('rollback').catch(() => {});
});

describe('the readable folders, kept until access changes', () => {
  it('works them out once however many transactions commit beside the request, where a set named by its snapshot took one each', async () => {
    const STATEMENTS = 6;
    const run = (keep: string) =>
      withPrincipal(app, viewer(), async (tx) => {
        await tx.execute(sql`select set_config('app.readable_keep', ${keep}, true)`);
        const shown: string[][] = [];
        for (let i = 0; i < STATEMENTS; i += 1) {
          shown.push(await paths(tx));
          await commitBeside();
        }
        return { shown, computed: await computed(tx) };
      });
    const all = Array.from({ length: STATEMENTS }, () => ALL);
    // The way back, and the baseline of the same run: the set named by its snapshot, as 342 did.
    expect(await run('snapshot')).toEqual({ shown: all, computed: STATEMENTS });
    expect(await run('')).toEqual({ shown: all, computed: 1 });
  });

  it('keeps them over what the request writes itself to any other table', async () => {
    const writer = who.writer as Caller;
    await withPrincipal(app, writer, async (tx) => {
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 1 });
      await tx.execute(sql`
        insert into memories (id, workspace_id, owner_principal_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
        values (${randomUUID()}, ${ws}, ${writer.principalId}, ${at('ops')}, '\\x00'::bytea, ${writer.principalId}, ${randomUUID()})`);
      await commitBeside();
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 0 });
    });
  });

  it('keeps them when a change to access beside the request is rolled back', async () => {
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      const end = await inFlight((other) => takeBack('ops', 'viewer', other));
      await end('rollback');
      await commitBeside();
      expect(await read(tx)).toEqual({ paths: ALL, computed: 0 });
    });
  });
});

const vault = () => at('vault');
// What it is, how it is made, what the viewer reads after it, and how often the set is worked out again
// for that: not at all for a new file, which is looked at alone (442).
const changesOf: [string, () => Promise<unknown>, string[], number?][] = [
  ['a grant taken back', () => takeBack('ops', 'viewer'), sorted(NOTES, DEALS)],
  ['a grant given', () => give('vault', 'viewer', 'view'), sorted(ALL, ['vault'])],
  ['the caller taken out of a group', () => leaveTeam(), sorted(NOTES, OPS)],
  [
    'the caller put in a group',
    async () => {
      const [group] =
        await seed`insert into groups (workspace_id, name) values (${ws}, 'vault-team') returning id`;
      await seed`
          insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
          values (${ws}, ${vault()}, 'group', ${group?.id}, 'view')`;
      // The grant alone shows the caller nothing: it is the membership that does.
      await seed`
          insert into group_members (workspace_id, group_id, principal_id)
          values (${ws}, ${group?.id}, ${viewer().principalId})`;
    },
    sorted(ALL, ['vault']),
  ],
  [
    'the caller removed from the workspace',
    () =>
      seed`delete from workspace_members where workspace_id = ${ws} and principal_id = ${viewer().principalId}`,
    sorted(OPS, DEALS),
  ],
  [
    'a folder restricted',
    () => seed`update nodes set access = 'restricted' where id = ${at('notes')}`,
    sorted(OPS, DEALS),
  ],
  [
    'a folder deleted',
    () => seed`update nodes set deleted_at = now() where id = ${at('notes')}`,
    sorted(OPS, DEALS),
  ],
  [
    'a folder moved under one the caller may not read',
    () => seed`
        update nodes set parent_id = case when id = ${at('notes')} then ${vault()}::uuid else parent_id end,
               ancestors = array[${vault()}::uuid] || ancestors, path = 'vault/' || path
         where id in (${at('notes')}, ${at('notes/team.md')})`,
    sorted(OPS, DEALS),
  ],
  [
    'a file made',
    () => seed`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
        values (${ws}, ${at('notes')}, 'file', 'new.md', 'notes/new.md', array[${at('notes')}::uuid], ${owner}, 'workspace', 1)`,
    sorted(ALL, ['notes/new.md']),
    0,
  ],
];

describe('a change to access that another transaction commits in the middle of a request', () => {
  it.each(changesOf)(
    'holds for the next statement: %s',
    async (_what, change, after, again = 1) => {
      await withPrincipal(app, viewer(), async (tx) => {
        expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
        await change();
        // Worked out again once, for the first statement after the change, and kept from there.
        expect(await read(tx)).toEqual({ paths: after, computed: again });
        await commitBeside();
        expect(await read(tx)).toEqual({ paths: after, computed: 0 });
      });
    },
  );

  it('holds for the next statement: a group deleted, which takes its members with it', async () => {
    // The members go by the foreign key's cascade, a statement no caller wrote.
    const [group] =
      await seed`insert into groups (workspace_id, name) values (${ws}, 'short-lived') returning id`;
    await seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${ws}, ${at('vault')}, 'group', ${group?.id}, 'view')`;
    await seed`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${ws}, ${group?.id}, ${viewer().principalId})`;
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: sorted(ALL, ['vault']), computed: 1 });
      // The grant stays behind (it names no group by a foreign key): only the cascade's delete of
      // group_members says that access changed.
      const before = await changes();
      await seed`delete from groups where id = ${group?.id}`;
      expect(await changes()).not.toEqual(before);
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
    });
  });

  it('holds from the commit, not from the write: a change still open when the set was worked out', async () => {
    const end = await inFlight((other) => takeBack('ops', 'viewer', other));
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      await commitBeside();
      expect(await read(tx)).toEqual({ paths: ALL, computed: 0 });
      await end('commit');
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
    });
  });

  it('holds for each of two changes made at once, whichever commits first', async () => {
    const first = await inFlight((other) => takeBack('ops', 'viewer', other));
    const second = await inFlight((other) => leaveTeam(other));
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      await second('commit');
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 1 });
      await first('commit');
      expect(await read(tx)).toEqual({ paths: NOTES, computed: 1 });
      expect(await read(tx)).toEqual({ paths: NOTES, computed: 0 });
    });
    // Each left a row, as neither saw the other's. The next change deletes both and leaves its own.
    expect(await changes()).toHaveLength(2);
    await give('ops', 'viewer', 'view');
    expect(await changes()).toHaveLength(1);
  });

  it('holds for a change made after a rollback to a savepoint undid an earlier one', async () => {
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      // The savepoint takes the first change, its row and its mark with it: the second leaves a row.
      await seed.begin(async (other) => {
        await other`savepoint first`;
        await takeBack('ops', 'viewer', other);
        await other`rollback to savepoint first`;
        await leaveTeam(other);
      });
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 1 });
    });
  });

  it('holds for a change made under repeatable read, which another change beside it does not fail', async () => {
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      let go = () => {};
      const waited = new Promise<void>((resolve) => {
        go = resolve;
      });
      let begun = () => {};
      const snapshot = new Promise<void>((resolve) => {
        begun = resolve;
      });
      const slow = seed.begin('isolation level repeatable read', async (other) => {
        await other`select 1`; // its snapshot: it sees the rows of access_changes there are now
        begun();
        await waited;
        // No audit event: two of those at once fail under repeatable read by themselves.
        await other`update nodes set deleted_at = now() where id = ${at('notes')}`;
      });
      slow.catch(() => {}); // awaited below
      await snapshot;
      try {
        // This one deletes the rows the slow one still sees. Locking them there would fail it (40001).
        await takeBack('ops', 'viewer');
        expect(await read(tx)).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
      } finally {
        go();
      }
      await slow;
      expect(await read(tx)).toEqual({ paths: DEALS, computed: 1 });
    });
  });
});

describe('a set kept for every connection', () => {
  /** The kept sets of a caller that are committed, oldest first. */
  const keptOf = async (caller: Caller) =>
    (
      await seed`
        select name, cardinality(ids) as ids from readable_kept
         where caller like ${`${ws} ${caller.actsAs}%`} order by id`
    ).map((row) => ({ name: String(row.name), ids: Number(row.ids) }));
  /** What the caller reads in a transaction of its own, and how often it computed for it. */
  const ask = (caller: Caller, db: Db = app) => withPrincipal(db, caller, read);

  it('is worked out once for a caller, whichever connection asks next', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    expect(await keptOf(viewer())).toHaveLength(1);
    // Another pool: connections that have never asked.
    const others = database.connect('app');
    for (const db of [app, others, app, others, others, app]) {
      await commitBeside();
      expect(await ask(viewer(), db)).toEqual({ paths: ALL, computed: 0 });
    }
    expect(await keptOf(viewer())).toHaveLength(1);
  });

  it('is one for each caller, and another for an admin who came through a board', async () => {
    const admin = who.admin as Caller;
    const everything = sorted(ALL, ['vault']);
    expect(await ask(admin)).toEqual({ paths: everything, computed: 1 });
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    expect(await ask(who.writer as Caller)).toEqual({ paths: sorted(NOTES, OPS), computed: 1 });
    // A board is an editor at most (board_role): the admin's own set is not its set.
    const board: Caller = { ...admin, board: true };
    expect(await ask(board)).toEqual({ paths: NOTES, computed: 1 });
    for (const [caller, reads] of [
      [admin, everything],
      [board, NOTES],
      [viewer(), ALL],
      [who.writer as Caller, sorted(NOTES, OPS)],
    ] as const) {
      expect(await ask(caller)).toEqual({ paths: reads, computed: 0 });
    }
  });

  it.each(changesOf)(
    'ends with a change to access, for the next request: %s',
    async (_what, change, after, again = 1) => {
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
      await change();
      expect(await ask(viewer())).toEqual({ paths: after, computed: again });
      expect(await ask(viewer())).toEqual({ paths: after, computed: 0 });
    },
  );

  it('is not ended by a new version of a file, nor by a commit that changes nothing of access', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    await seed`update nodes set current_version = current_version + 1, updated_at = now() where id = ${at('notes/team.md')}`;
    await commitBeside();
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
  });

  it('is left by no transaction that rolls back', async () => {
    const failed = new Error('undone on purpose');
    await expect(
      withPrincipal(app, viewer(), async (tx) => {
        expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
        throw failed;
      }),
    ).rejects.toBe(failed);
    expect(await keptOf(viewer())).toEqual([]);
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
  });

  it('is neither taken nor left by a transaction that has changed access itself, whatever it sets by hand', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    const [before] = await keptOf(viewer());
    const scoped = (tx: postgres.TransactionSql) => tx`
      select set_config('app.workspace_id', ${ws}, true), set_config('app.acts_as', ${viewer().principalId}, true)`;
    const reads = async (tx: postgres.TransactionSql) =>
      (await tx`select path from nodes where id = any (readable_node_ids()) order by path`).map(
        (row) => row.path,
      );
    await seed.begin(async (tx) => {
      await scoped(tx);
      await takeBack('ops', 'viewer', tx);
      // 342's mark cleared by hand: the transaction's own row in access_changes still says it.
      await tx`select set_config('app.readable_written', 'off', true)`;
      expect(await reads(tx)).toEqual(sorted(NOTES, DEALS));
      // The grant is back before the commit: a set stored above would name the state after it.
      await tx`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        values (${ws}, ${at('ops')}, 'principal', ${viewer().principalId}, 'view')`;
      expect(await reads(tx)).toEqual(ALL);
    });
    // Nothing of that transaction is kept: the one row is the first one, whose name is past.
    expect(await keptOf(viewer())).toEqual([before]);
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
  });

  it('is taken but not stored by a transaction that may only read', async () => {
    const readOnly = () => withPrincipal(app, viewer(), read, { accessMode: 'read only' });
    expect(await readOnly()).toEqual({ paths: ALL, computed: 1 });
    expect(await keptOf(viewer())).toEqual([]);
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    expect(await readOnly()).toEqual({ paths: ALL, computed: 0 });
  });

  it('is stored by one of several transactions that work it out at once', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = () => {};
    const first = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const one = withPrincipal(app, viewer(), async (tx) => {
      const answer = await read(tx);
      asked();
      await held;
      return answer;
    });
    await first;
    try {
      // The first one's row is not committed, so this one computes too, and waits for nothing.
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    } finally {
      release();
    }
    expect(await one).toEqual({ paths: ALL, computed: 1 });
    expect(await keptOf(viewer())).toHaveLength(1);
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
  });

  it('is stored once by a transaction, however often access changes while it runs', async () => {
    await withPrincipal(app, viewer(), async (tx) => {
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      await takeBack('ops', 'viewer');
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
    });
    // What it stored is the set from before the change, which nobody takes any more.
    expect(await keptOf(viewer())).toHaveLength(1);
    expect(await ask(viewer())).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
    expect(await ask(viewer())).toEqual({ paths: sorted(NOTES, DEALS), computed: 0 });
  });

  it('is ended by a change and by no time (DEV-35179)', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    await seed`update readable_kept set kept_at = kept_at - interval '30 days'`;
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
    await takeBack('ops', 'viewer');
    expect(await ask(viewer())).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
    // The new row took the old one's place.
    expect(await keptOf(viewer())).toHaveLength(1);
  });

  // Security review of #1073, finding 1: there a set older than five minutes was not taken, and the
  // store found the old row under the same name and kept nothing, so every request of a quiet server
  // computed, [1, 1, 1, 1, 1, 1, 1] here. No time ends a set (442): one computation, from any connection.
  it('is worked out once and then taken by every request, an hour on, from any connection', async () => {
    const others = database.connect('app');
    const computed = [(await ask(viewer())).computed];
    await seed`update readable_kept set kept_at = kept_at - interval '1 hour'`;
    for (const db of [app, others, app, others, app, others]) {
      computed.push((await ask(viewer(), db)).computed);
    }
    expect(computed).toEqual([1, 0, 0, 0, 0, 0, 0]);
    expect(await keptOf(viewer())).toHaveLength(1);
  });

  it('is not stored while vacuum is behind on the rows that stores have replaced', async () => {
    // The same function with the limit at 100 dead pieces, where it is 128,000: one set of 20,000
    // ids is 160 of them.
    const [made] =
      await seed`select pg_get_functiondef('readable_kept_store(text, text, uuid[])'::regprocedure) as text`;
    expect(String(made?.text)).toContain('> 128000');
    await seed.unsafe(String(made?.text).replace('> 128000', '> 100'));
    const dead = async () => {
      await seed`select pg_stat_force_next_flush()`;
      await seed`select pg_stat_clear_snapshot()`;
      const [row] = await seed`
        select pg_stat_get_dead_tuples(reltoastrelid)::int as n from pg_class where oid = 'readable_kept'::regclass`;
      return row?.n as number;
    };
    try {
      await seed`
        insert into readable_kept (caller, name, ids)
        select 'nobody', 'none', array_agg(gen_random_uuid()) from generate_series(1, 20000)`;
      await seed`delete from readable_kept where caller = 'nobody'`;
      expect(await dead()).toBeGreaterThan(100);
      // Nothing is stored: every transaction works its set out, once, and reads what it should.
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
      expect(await keptOf(viewer())).toEqual([]);
      await seed.unsafe('vacuum readable_kept');
      expect(await dead()).toBe(0);
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
    } finally {
      await seed.unsafe(String(made?.text));
    }
  });

  it('ends when one of the four tables gets a new file, as a rewrite gives it', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    const before = (await keptOf(viewer()))[0]?.name;
    await seed.unsafe('vacuum full group_members');
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    const after = (await keptOf(viewer()))[0]?.name;
    expect(before).toBeTypeOf('string');
    expect(after).toBeTypeOf('string');
    expect(after).not.toBe(before);
  });

  it('ends when the function that works the set out is replaced', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    const [made] =
      await seed`select pg_get_functiondef('readable_node_ids_now()'::regprocedure) as text`;
    // The same function with one word more: Postgres would run another text from here on.
    await seed.unsafe(String(made?.text).replace('begin', 'begin -- again\n'));
    try {
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
      expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
    } finally {
      await seed.unsafe(String(made?.text));
    }
  });

  it('outlives a change made with the triggers off until the owner says so', async () => {
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    // Nothing a request can do: turning a trigger off takes the table's owner. A restore does the
    // same for all of them with session_replication_role, which CI's job without a superuser refuses.
    await seed`alter table grants disable trigger grants_access_changed`;
    try {
      await takeBack('ops', 'viewer');
    } finally {
      await seed`alter table grants enable trigger grants_access_changed`;
    }
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 0 });
    // The line deploy/README.md gives for it.
    await seed`insert into access_changes default values`;
    expect(await ask(viewer())).toEqual({ paths: sorted(NOTES, DEALS), computed: 1 });
  });

  it('is kept for one transaction with app.readable_keep = transaction, and not at all past a snapshot with any other value', async () => {
    const asking = (keep: string) =>
      withPrincipal(app, viewer(), async (tx) => {
        await tx.execute(sql`select set_config('app.readable_keep', ${keep}, true)`);
        const first = await read(tx);
        await commitBeside();
        return [first.computed, (await read(tx)).computed];
      });
    expect(await asking('transaction')).toEqual([1, 0]);
    expect(await asking('transaction')).toEqual([1, 0]);
    expect(await keptOf(viewer())).toEqual([]);
    for (const keep of ['snapshot', 'no such way']) {
      expect(await asking(keep), keep).toEqual([1, 1]);
    }
    expect(await keptOf(viewer())).toEqual([]);
    expect(await asking('')).toEqual([1, 0]);
    expect(await asking('')).toEqual([0, 0]);
  });

  it('says in the log of Postgres, once a connection, how sets are kept there', async () => {
    const said: string[] = [];
    const one = postgres(database.appUrl, {
      max: 1,
      onnotice: (notice) => said.push(String(notice.message)),
    });
    try {
      await one`set client_min_messages = log`; // the client gets what else only the log does
      const asks = (keep: string) =>
        one.begin(async (tx) => {
          await tx`
            select set_config('app.workspace_id', ${ws}, true), set_config('app.acts_as', ${viewer().principalId}, true),
                   set_config('app.readable_keep', ${keep}, true)`;
          await tx`select cardinality(readable_node_ids())`;
        });
      for (const keep of ['', '', 'transaction', 'transaction', 'snapshot', 'snapshot', ''])
        await asks(keep);
      expect(said.filter((line) => line.startsWith('readable sets: '))).toEqual([
        'readable sets: kept until access changes, for all connections (app.readable_keep is not set)',
        'readable sets: kept until access changes, for one transaction (app.readable_keep = transaction)',
        'readable sets: worked out again after every commit, as before DEV-35560 (app.readable_keep = snapshot)',
        'readable sets: kept until access changes, for all connections (app.readable_keep is not set)',
      ]);
    } finally {
      await one.end({ timeout: 5 });
    }
  });

  // The review of #1073 with #1160: a purged workspace left its kept sets (ids, no text) until later
  // stores came to them. delete_workspace_rows (41-lifecycle.sql) takes them with the workspace.
  it("goes with its workspace when that is purged, and every other workspace's stays as it was", async () => {
    const [org] = await seed`select organization_id as id from workspaces where id = ${ws}`;
    const [made] = await seed`
      insert into workspaces (organization_id, name, slug) values (${org?.id}, 'gone', 'gone') returning id`;
    const gone = made?.id as string;
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', 'gone@test', 'gone') returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${gone}, ${person?.id}, 'admin')`;
    await seed`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
      values (${gone}, 'folder', 'notes', 'notes', ${person?.id}, 'workspace', 'open', 'inherit')`;
    const theirs: Caller = {
      ...caller(person?.id, 'admin'),
      workspaceId: gone,
      workspaceSlug: 'gone',
    };
    expect(await ask(viewer())).toEqual({ paths: ALL, computed: 1 });
    expect(await ask(who.admin as Caller)).toEqual({
      paths: sorted(ALL, ['vault']),
      computed: 1,
    });
    expect(await ask(theirs)).toEqual({ paths: ['notes'], computed: 1 });
    expect(await ask({ ...theirs, board: true })).toEqual({ paths: ['notes'], computed: 1 });
    const kept = async () =>
      (await seed`select id, caller, name, kept_at::text from readable_kept order by id`).map(
        (row) => ({
          id: String(row.id),
          caller: String(row.caller),
          name: String(row.name),
          keptAt: String(row.kept_at),
        }),
      );
    const ofGone = (row: { caller: string }) => row.caller.startsWith(`${gone} `);
    const before = await kept();
    expect(before.filter(ofGone)).toHaveLength(2);
    expect(before.filter((row) => !ofGone(row))).toHaveLength(2);
    await seed`select delete_workspace_rows(${gone}::uuid)`;
    expect(await kept()).toEqual(before.filter((row) => !ofGone(row)));
  });
});

describe('what stays as it was', () => {
  it('shows a request its own change to access at once, and every later change of others with it', async () => {
    const manager = who.manager as Caller;
    await withPrincipal(app, manager, async (tx) => {
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 1 });
      await commitBeside();
      expect(await read(tx)).toEqual({ paths: sorted(NOTES, OPS), computed: 0 });
      // The manager gives their own grant up: the request reads the folder no longer.
      await tx.execute(sql`
        delete from grants where node_id = ${at('ops')} and grantee_id = ${manager.principalId}`);
      const after = await read(tx);
      expect(after.paths).toEqual(NOTES);
      // From its own change on, every call computes (342): others' changes hold at once too.
      expect(after.computed).toBeGreaterThan(0);
      await give('deals', 'manager', 'view');
      for (let i = 0; i < 2; i += 1) {
        const later = await read(tx);
        expect(later.paths).toEqual(sorted(NOTES, DEALS));
        expect(later.computed).toBeGreaterThan(0);
      }
    });
  });

  it('keeps one set to the end of a transaction that asked for that, as a search does', async () => {
    await withPrincipal(app, viewer(), async (tx) => {
      await tx.execute(sql`select set_config('app.readable_per_request', 'on', true)`);
      expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
      await takeBack('ops', 'viewer');
      expect(await read(tx)).toEqual({ paths: ALL, computed: 0 });
    });
    expect(await withPrincipal(app, viewer(), paths)).toEqual(sorted(NOTES, DEALS));
  });

  it('reads one snapshot in a repeatable read transaction', async () => {
    await withPrincipal(
      app,
      viewer(),
      async (tx) => {
        expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
        await takeBack('ops', 'viewer');
        expect(await read(tx)).toEqual({ paths: ALL, computed: 0 });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  });
});

describe('access_changes', () => {
  it('gets a row from any statement on each of the four tables, a truncate too, once a transaction', async () => {
    const STATEMENTS = (table: string) => [
      // An insert into nodes counts only with a node that shuts what is below it (442).
      table === 'nodes'
        ? `insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
           select '${ws}', 'folder', x, x, '${owner}', 'workspace', 'restricted', 'inherit' from (select gen_random_uuid()::text) r(x)`
        : `insert into ${table} select * from ${table} where false`,
      `update ${table} set workspace_id = workspace_id where false`,
      `delete from ${table} where false`,
      `truncate ${table} cascade`,
    ];
    const rows = async (tx: postgres.TransactionSql) =>
      (await tx`select seq from access_changes order by seq`).map((row) => String(row.seq));
    let checked = 0;
    for (const table of TABLES) {
      for (const statement of STATEMENTS(table)) {
        const end = await inFlight(async (tx) => {
          const before = await rows(tx);
          await tx.unsafe(statement);
          const after = await rows(tx);
          // One row of its own, and the rows before it deleted.
          expect({ statement, rows: after.length }).toEqual({ statement, rows: 1 });
          expect(before, statement).not.toContain(after[0]);
          // The transaction's later statements add none.
          await tx.unsafe(statement);
          expect(await rows(tx), statement).toEqual(after);
          checked += 1;
        });
        await end('rollback');
      }
    }
    expect(checked).toBe(TABLES.length * 4);
  });

  it('has its triggers, for every kind of statement, on each table the readable folders are worked out from', async () => {
    // Which tables those are is read from the function's own text in readable-kept.test.ts.
    const triggers = await seed`
      select c.relname as "table", t.tgname as name, t.tgenabled as enabled, pg_get_triggerdef(t.oid) as made
        from pg_trigger t join pg_class c on c.oid = t.tgrelid
       where (t.tgname like '%\\_access\\_changed%' or t.tgname = 'nodes_access_added') and not t.tgisinternal order by c.relname, t.tgname`;
    expect(
      triggers.map((row) => ({
        name: row.name,
        enabled: row.enabled,
        when: / (BEFORE|AFTER) (.*) ON /.exec(row.made)?.slice(1, 3).join(' '),
        each: /FOR EACH (\w+)/.exec(row.made)?.[1],
        calls: /EXECUTE FUNCTION (\w+)/.exec(row.made)?.[1],
      })),
    ).toEqual([
      ...['grants', 'group_members'].map((table) => ({
        name: `${table}_access_changed`,
        enabled: 'O',
        when: 'BEFORE INSERT OR DELETE OR UPDATE OR TRUNCATE',
        each: 'STATEMENT',
        calls: 'access_changed',
      })),
      {
        name: 'nodes_access_added',
        enabled: 'O',
        when: 'AFTER INSERT',
        each: 'STATEMENT',
        calls: 'access_nodes_added',
      },
      {
        name: 'nodes_access_changed',
        enabled: 'O',
        // Every column but current_version and updated_at, as 437's trigger has them.
        when: 'BEFORE DELETE OR UPDATE OF id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at, created_at OR TRUNCATE',
        each: 'STATEMENT',
        calls: 'access_changed',
      },
      {
        name: 'nodes_access_changed_rows',
        enabled: 'O',
        when: 'AFTER UPDATE',
        each: 'STATEMENT',
        calls: 'access_changed_nodes',
      },
      {
        name: 'workspace_members_access_changed',
        enabled: 'O',
        when: 'BEFORE INSERT OR DELETE OR UPDATE OR TRUNCATE',
        each: 'STATEMENT',
        calls: 'access_changed',
      },
    ]);
  });

  it('gets no row from a new version of a file, and one from a row trigger that rewrites what the set reads', async () => {
    const file = at('notes/team.md');
    const before = await changes();
    await seed`update nodes set current_version = current_version + 1, updated_at = now() where id = ${file}`;
    expect(await changes()).toEqual(before);
    // An update that names a deciding column leaves its row, whatever it changes.
    await seed`update nodes set access = access where id = ${file}`;
    const named = await changes();
    expect(named).not.toEqual(before);
    // The same version write, with a row trigger that restricts the folder's file behind its back.
    await seed.unsafe(`
      create function test_rewrite() returns trigger language plpgsql as $$
      begin new.deleted_at := now(); return new; end $$;
      create trigger test_rewrite before update of current_version on nodes
        for each row execute function test_rewrite()`);
    try {
      await withPrincipal(app, viewer(), async (tx) => {
        expect(await read(tx)).toEqual({ paths: ALL, computed: 1 });
        await seed`update nodes set current_version = current_version + 1, updated_at = now() where id = ${file}`;
        expect(await changes()).not.toEqual(named);
        expect(await read(tx)).toEqual({
          paths: ALL.filter((path) => path !== 'notes/team.md'),
          computed: 1,
        });
      });
    } finally {
      await seed.unsafe('drop trigger test_rewrite on nodes; drop function test_rewrite()');
    }
  });

  it('gets its row from a copy, and from the owner as from any other role', async () => {
    const before = await changes();
    const copy =
      await seed`copy grants (workspace_id, node_id, grantee_kind, grantee_id, role) from stdin`.writable();
    await new Promise<void>((resolve, reject) => {
      copy.on('error', reject);
      copy.on('finish', resolve);
      copy.end(`${ws}\t${at('vault')}\tprincipal\t${viewer().principalId}\tview\n`);
    });
    const copied = await changes();
    expect(copied).not.toEqual(before);
    expect(await withPrincipal(app, viewer(), paths)).toEqual(sorted(ALL, ['vault']));
    await seed.begin(async (tx) => {
      await tx`set local role onebrain_owner`;
      await tx`delete from grants where node_id = ${at('vault')}`;
    });
    expect(await changes()).not.toEqual(copied);
    expect(await withPrincipal(app, viewer(), paths)).toEqual(ALL);
  });

  it('is read and written by no role of the API, the worker or the loop, and neither is a kept set', async () => {
    for (const role of ['app', 'worker', 'loop'] as const) {
      const db = database.connect(role).$client;
      for (const statement of [
        'select seq from access_changes',
        'insert into access_changes default values',
        'delete from access_changes',
        'select name from readable_kept',
        "insert into readable_kept (caller, name, ids) values ('a', 'b', '{}')",
        "update readable_kept set kept_at = now() + interval '1 day'",
        'delete from readable_kept',
        'select seq from access_new_nodes',
        "insert into access_new_nodes (node_ids) values ('{}')",
        'delete from access_new_nodes',
        "select readable_with_new('{}', '{}')",
        'select access_change_noted()',
        "select readable_kept_store('a', 'b', '{}')",
      ]) {
        await expect(db.unsafe(statement), `${role}: ${statement}`).rejects.toMatchObject({
          code: '42501',
        });
      }
    }
  });
});

// Last: the deploy puts readable_node_ids_now() back as 102 states it, which ends the counting.
describe('the deploy that first makes the triggers', () => {
  const triggers = async () =>
    (
      await seed`
        select tgname from pg_trigger where tgname like '%\\_access\\_changed%' and not tgisinternal order by tgname`
    ).map((row) => row.tgname);

  it('waits for a transaction that changed access without leaving a row, and only then brings the new function', async () => {
    // A set that is kept when the deploy begins.
    await withPrincipal(app, viewer(), read);
    expect(await seed`select 1 from readable_kept`).toHaveLength(1);
    // The database before this change: nothing adds a row for a change to access.
    const made = await triggers();
    expect(made).toEqual(
      [...TABLES.map((table) => `${table}_access_changed`), 'nodes_access_changed_rows'].sort(),
    );
    for (const trigger of made)
      await seed.unsafe(`drop trigger ${trigger} on ${trigger.replace(/_access_changed.*/, '')}`);
    const folder = mkdtempSync(join(tmpdir(), 'ob-access-changes-'));
    folders.push(folder);
    cpSync(fileURLToPath(new URL('../sql', import.meta.url)), folder, { recursive: true });
    writeFileSync(join(folder, '999-again.sql'), 'select 1;\n');
    const before = await changes();
    const end = await inFlight((other) => takeBack('ops', 'viewer', other));
    expect(await changes()).toEqual(before);
    const deploy = runMigrations(
      database.url,
      { timeoutMs: 60_000, attempts: 5, retryWaitMs: 50, maxRetryWaitMs: 50 },
      folder,
    );
    deploy.catch(() => {}); // awaited below
    // The deploy asks for the lock a trigger on grants needs, which the open change keeps from it.
    const deadline = Date.now() + 600_000; // a deploy takes minutes on a busy runner
    for (;;) {
      const waiting = await seed`
        select 1 from pg_locks
         where not granted and relation = 'grants'::regclass
           and database = (select oid from pg_database where datname = current_database())`;
      if (waiting.length > 0) break;
      if (Date.now() > deadline) throw new Error('the deploy never waited for grants');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await triggers()).toEqual([]);
    await end('commit');
    await deploy;
    expect(await triggers()).toEqual(made);
    // The run left a row of its own, which ends every set kept before it, and none of them is left.
    const after = await changes();
    expect(after).not.toEqual(before);
    expect(await seed`select 1 from readable_kept`).toHaveLength(0);
    // And from here a change leaves its row again.
    await give('ops', 'viewer', 'view');
    expect(await changes()).not.toEqual(after);
  }, 900_000);

  // The nightly dump is data only and loads into a freshly migrated database (deploy/backup.sh):
  // a row the files made there would collide with the dump's.
  it('leaves no row in a migrated database without a workspace, where a dump has to load', async () => {
    const fresh = await createTestDatabase();
    const owner = postgres(fresh.url, { max: 1, onnotice: () => {} });
    try {
      expect(await owner`select 1 from workspaces`).toHaveLength(0);
      expect(await owner`select 1 from access_changes`).toHaveLength(0);
      expect(await owner`select 1 from readable_kept`).toHaveLength(0);
      expect(await owner`select 1 from access_new_nodes`).toHaveLength(0);
    } finally {
      await owner.end({ timeout: 5 });
      await fresh.drop();
    }
  });
});
