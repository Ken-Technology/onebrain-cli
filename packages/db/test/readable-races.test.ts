// Readers and writers truly at once on the sets that are kept until access changes
// (sql/440-readable-until-access-changes.sql, sql/442-readable-new-nodes.sql, DEV-35179): from the
// security review of both. What the API's roles may do with the tables, writes that reach nodes,
// grants or members another way than by a statement of their own, named orders of two connections, and
// a run that holds every statement of every reader to the set worked out anew under its one snapshot.
// readable-differential.test.ts takes random orders one step at a time; here the steps overlap.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Sql = postgres.Sql;
let database: TestDatabase;
let seed: Sql; // admin
const opened: Sql[] = [];
let ws = '';
let ws2 = '';
const p: Record<string, string> = {};
let team = '';
const node: Record<string, string> = {};

const quiet = { max: 1, onnotice: () => {} };
const open = (url: string) => {
  const c = postgres(url, quiet);
  opened.push(c);
  return c;
};

async function addNode(
  path: string,
  o: {
    restricted?: boolean;
    deleted?: boolean;
    owner?: string;
    priv?: boolean;
    workspace?: string;
  } = {},
  on: Sql | postgres.TransactionSql = seed,
) {
  const parts = path.split('/');
  const anc = parts.slice(0, -1).map((_, i) => node[parts.slice(0, i + 1).join('/')] as string);
  const file = path.endsWith('.md');
  const [row] = await on`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version, deleted_at)
    values (${o.workspace ?? ws}, ${anc.at(-1) ?? null}, ${file ? 'file' : 'folder'}, ${parts.at(-1) ?? path}, ${path},
            ${`{${anc.join(',')}}`}::uuid[], ${(o.owner ?? p.admin) as string}, ${o.priv ? 'private' : 'workspace'},
            ${file ? null : o.restricted ? 'restricted' : 'open'}, ${file ? null : 'inherit'}, ${file ? 1 : null},
            ${o.deleted ? new Date() : null})
    returning id`;
  node[path] = row?.id;
  return row?.id as string;
}

/** One transaction of a caller on its own connection, as onebrain_app. */
async function as<T>(
  c: Sql,
  who: string,
  fn: (tx: postgres.TransactionSql) => Promise<T>,
  o: { board?: boolean; options?: string; workspace?: string } = {},
): Promise<T> {
  return (await c.begin(o.options ?? '', async (tx) => {
    await tx`select set_config('app.workspace_id', ${o.workspace ?? ws}, true), set_config('app.principal_id', ${who}, true),
                    set_config('app.acts_as', ${who}, true), set_config('app.request_id', ${randomUUID()}, true)`;
    if (o.board) await tx`select set_config('app.board', 'on', true)`;
    return fn(tx);
  })) as T;
}
/** What the statement's policy shows, what the kept path gives and what a fresh computation gives. */
const look = async (tx: postgres.TransactionSql) => {
  const [row] = await tx`
    select readable_node_ids() = test_now() as same,
           (select coalesce(array_agg(n.id order by n.id), '{}') from nodes n) = test_now() as same_rows,
           (select coalesce(array_agg(n.path order by n.path), '{}') from nodes n) as paths`;
  return row as unknown as { same: boolean; same_rows: boolean; paths: string[] };
};
const kept = async () =>
  (await seed`select caller, name, cardinality(ids) as n from readable_kept order by id`).map(
    (r) => ({
      caller: r.caller as string,
      name: (r.name as string).split(' ').slice(2).join(' '),
      n: r.n as number,
    }),
  );

beforeAll(async () => {
  database = await createTestDatabase();
  seed = open(database.url);
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const mk = async (slug: string) =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id as string;
  ws = await mk('kenso');
  ws2 = await mk('other');
  const person = async (name: string, role: string | null, workspace = ws) => {
    const [row] =
      await seed`insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    if (role)
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${workspace}, ${row?.id}, ${role})`;
    p[name] = row?.id;
  };
  await person('admin', 'admin');
  await person('editor', 'editor');
  await person('viewer', 'viewer');
  await person('viewer2', 'viewer');
  await person('stranger', null);
  await person('other', 'admin', ws2);
  team = (
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`
  )[0]?.id;
  await addNode('notes');
  await addNode('notes/a.md');
  await addNode('ops', { restricted: true });
  await addNode('ops/runbook.md');
  await addNode('vault', { restricted: true });
  await addNode('vault/secret.md');
  await addNode('pub');
  await addNode('pub/sub');
  await addNode('pub/sub/x.md');
  await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node.ops as string}, 'principal', ${p.viewer as string}, 'view')`;
  await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node.ops as string}, 'principal', ${p.stranger as string}, 'view')`;
  // A fresh computation that counts itself, and one the app role may ask for beside the kept path.
  await seed`alter function readable_node_ids_now() rename to readable_node_ids_counted`;
  await seed.unsafe(`
    create function readable_node_ids_now() returns uuid[]
    language plpgsql stable security definer set search_path = public, pg_temp as $$
    begin
      perform set_config('test.computed',
        (coalesce(nullif(current_setting('test.computed', true), ''), '0')::int + 1)::text, true);
      return readable_node_ids_counted();
    end $$;
    create function test_now() returns uuid[]
    language sql stable security definer set search_path = public, pg_temp as $$ select readable_node_ids_counted() $$;
    alter function readable_node_ids_now() owner to onebrain_owner;
    alter function test_now() owner to onebrain_owner;
    revoke execute on function readable_node_ids_now(), test_now() from public;
    grant execute on function test_now() to onebrain_app;`);
}, 120_000);
afterAll(async () => {
  for (const c of opened) await c.end({ timeout: 5 }).catch(() => {});
  await database?.drop();
});

describe('the tables behind the kept sets', () => {
  it('gives the app, worker and loop roles nothing on the three tables or their functions', async () => {
    for (const role of ['app', 'worker', 'loop'] as const) {
      const c = open(
        { app: database.appUrl, worker: database.workerUrl, loop: database.loopUrl }[role],
      );
      for (const q of [
        'select * from readable_kept',
        'select * from access_changes',
        'select * from access_new_nodes',
        "insert into readable_kept (caller, name, ids) values ('a', 'b', '{}')",
        'insert into access_changes default values',
        "insert into access_new_nodes (node_ids) values ('{}')",
        'delete from access_changes',
        'delete from readable_kept',
        'delete from access_new_nodes',
        "select readable_kept_store('a', 'b', '{}')",
        "select readable_with_new('{}', '{}')",
        'select access_change_noted()',
        'select readable_node_ids_counted()',
        "select nextval('access_changes_seq_seq')",
        "select setval('access_changes_seq_seq', 1)",
      ]) {
        const error = await c.unsafe(q).then(
          () => 'ALLOWED',
          (e: { code?: string }) => e.code,
        );
        expect([role, q, error]).toEqual([role, q, '42501']);
      }
    }
  });
});

const ownRow = async (tx: postgres.TransactionSql) =>
  (await tx`select count(*)::int as n from access_changes where xid = pg_current_xact_id()`)[0]
    ?.n as number;

describe('a write that reaches the four tables another way leaves its row', () => {
  const cases: [string, (tx: postgres.TransactionSql) => Promise<unknown>][] = [
    [
      'a group deleted (members cascade)',
      async (tx) => {
        const [g] =
          await tx`insert into groups (workspace_id, name) values (${ws}, ${randomUUID()}) returning id`;
        await tx`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${g?.id}, ${p.viewer as string})`;
        await tx`delete from access_changes`;
        await tx`delete from groups where id = ${g?.id}`;
      },
    ],
    [
      'a node deleted for good (its grants cascade)',
      async (tx) => {
        const id = await addNode(`pub/${randomUUID()}.md`, {}, tx);
        await tx`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${id}, 'principal', ${p.viewer as string}, 'view')`;
        await tx`delete from access_changes`;
        await tx`delete from nodes where id = ${id}`;
      },
    ],
    [
      'a workspace deleted',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`delete from workspaces where id = ${ws2}`;
      },
    ],
    [
      'a principal deleted',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`delete from principals where id = ${p.stranger as string}`;
      },
    ],
    [
      'an upsert that updates a column the set reads',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`insert into nodes (id, workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
               select id, workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy from nodes where id = ${node.pub as string}
               on conflict (id) do update set access = 'restricted'`;
      },
    ],
    [
      'a merge that restricts a folder',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`merge into nodes n using (select ${node.pub as string}::uuid as id) s on n.id = s.id
               when matched then update set access = 'restricted'`;
      },
    ],
    [
      'a writable CTE that deletes a grant',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`with gone as (delete from grants where node_id = ${node.ops as string} returning 1) select count(*) from gone`;
      },
    ],
    [
      'a node made restricted by its insert',
      async (tx) => {
        await tx`delete from access_changes`;
        await addNode(`r${randomUUID()}`, { restricted: true }, tx);
      },
    ],
    [
      'a node made already deleted',
      async (tx) => {
        await tx`delete from access_changes`;
        await addNode(`pub/${randomUUID()}.md`, { deleted: true }, tx);
      },
    ],
    [
      '65 nodes in one statement',
      async (tx) => {
        await tx`delete from access_changes`;
        await tx`insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
               select ${ws}, ${node.pub as string}, 'file', i || '.md', 'pub/' || gen_random_uuid() || '.md', array[${node.pub as string}::uuid], ${p.admin as string}, 'workspace', 1
                 from generate_series(1, 65) i`;
      },
    ],
  ];
  it.each(cases)('%s', async (_what, change) => {
    const ROLLBACK = new Error('rollback');
    let own = -1;
    let error: unknown;
    await seed
      .begin(async (tx) => {
        try {
          await tx.savepoint(async (sp) => {
            await change(sp);
          });
        } catch (e) {
          error = e;
        }
        own = await ownRow(tx);
        throw ROLLBACK;
      })
      .catch((e) => {
        if (e !== ROLLBACK) throw e;
      });
    expect(error).toBeUndefined();
    expect(own).toBe(1);
  });

  it('a plain new node leaves a note and no row; a new version leaves neither', async () => {
    const ROLLBACK = new Error('rollback');
    await seed
      .begin(async (tx) => {
        await tx`delete from access_changes`;
        await tx`delete from access_new_nodes`;
        const id = await addNode(`pub/${randomUUID()}.md`, {}, tx);
        expect(await ownRow(tx)).toBe(0);
        expect((await tx`select node_ids from access_new_nodes`).map((r) => r.node_ids)).toEqual([
          [id],
        ]);
        await tx`update nodes set current_version = 2, updated_at = now() where id = ${id}`;
        expect(await ownRow(tx)).toBe(0);
        expect((await tx`select count(*)::int as n from access_new_nodes`)[0]?.n).toBe(1);
        throw ROLLBACK;
      })
      .catch((e) => {
        if (e !== ROLLBACK) throw e;
      });
  });
});

describe('interleavings with real connections', () => {
  it('a statement that began before a grant was taken back stores its set late, under the old name; nobody after takes it', async () => {
    await seed`delete from readable_kept`;
    const r1 = open(database.appUrl);
    const r2 = open(database.appUrl);
    const lock = open(database.url);
    await lock`select pg_advisory_lock(424242)`;
    // r1's statement takes its snapshot, then waits for the lock before it asks for its set.
    const late = as(r1, p.viewer as string, async (tx) => {
      const [row] = await tx`
        select pg_advisory_xact_lock_shared(424242)::text as waited,
               readable_node_ids() = test_now() as same,
               (select coalesce(array_agg(n.path order by n.path), '{}') from nodes n) as paths,
               current_setting('test.computed', true) as computed`;
      return row;
    });
    for (;;) {
      const [w] =
        await seed`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and objid = 424242`;
      if (w?.n) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await seed`delete from grants where node_id = ${node.ops as string} and grantee_id = ${p.viewer as string}`;
    await lock`select pg_advisory_unlock(424242)`;
    const old = await late;
    const after = await kept();
    // Its own snapshot is from before the commit: Postgres shows it the old rows.
    expect(old?.paths).toContain('ops/runbook.md');
    expect(old?.same).toBe(true);
    expect(after.length).toBe(1); // stored late, after the change committed
    const now = await as(r2, p.viewer as string, look);
    expect(now.paths).not.toContain('ops/runbook.md');
    expect(now.paths).not.toContain('ops');
    expect([now.same, now.same_rows]).toEqual([true, true]);
    await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node.ops as string}, 'principal', ${p.viewer as string}, 'view')`;
  });

  it('a recall that is open (app.readable_per_request = changes) loses the folder at its next statement, on its cursor and from the shared table', async () => {
    await seed`delete from readable_kept`;
    const r1 = open(database.appUrl);
    const r2 = open(database.appUrl);
    await as(r1, p.viewer as string, async (tx) => {
      await tx`select set_config('app.readable_per_request', 'changes', true)`;
      const a = await look(tx);
      expect(a.paths).toContain('ops/runbook.md');
      const [c1] = await tx`select current_setting('test.computed', true) as n`;
      const again = await look(tx);
      const [c2] = await tx`select current_setting('test.computed', true) as n`;
      expect(again.paths).toEqual(a.paths);
      expect(c2?.n).toBe(c1?.n); // kept
      // Its store commits with it: until then another connection of the caller computes for itself
      // (and stores, committing first), after which every connection takes that set.
      const count = async (t2: postgres.TransactionSql) => ({
        ...(await look(t2)),
        computed: (await t2`select current_setting('test.computed', true) as n`)[0]?.n ?? '',
      });
      const other = await as(r2, p.viewer as string, count);
      expect(other.paths).toEqual(a.paths);
      expect(other.computed).toBe('1');
      // While the first is open it holds the name's lock: nobody else stores, each computes for itself.
      const third = await as(r2, p.viewer as string, count);
      expect([third.paths, third.computed]).toEqual([a.paths, '1']);
      await seed`delete from grants where node_id = ${node.ops as string} and grantee_id = ${p.viewer as string}`;
      const b = await look(tx);
      expect(b.paths).not.toContain('ops/runbook.md');
      expect([b.same, b.same_rows]).toEqual([true, true]);
      const c = await as(r2, p.viewer as string, look);
      expect(c.paths).not.toContain('ops/runbook.md');
    });
    await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node.ops as string}, 'principal', ${p.viewer as string}, 'view')`;
    // Once a transaction that stored has committed, the next one takes its set.
    const count = async (t2: postgres.TransactionSql) => {
      await look(t2);
      return (await t2`select current_setting('test.computed', true) as n`)[0]?.n ?? '';
    };
    expect([
      await as(r2, p.viewer as string, count),
      await as(r1, p.viewer as string, count),
      await as(r2, p.viewer as string, count),
    ]).toEqual(['1', '', '']);
  });

  it('a new node under a closed folder, committed around a full change, is shown to the admin and never to the viewer', async () => {
    await seed`delete from readable_kept`;
    const r1 = open(database.appUrl);
    const wA = open(database.url);
    const name = `vault/${randomUUID()}.md`;
    const pubName = `pub/${randomUUID()}.md`;
    let commitA: () => void = () => {};
    const heldA = new Promise<void>((r) => {
      commitA = r;
    });
    let madeA: () => void = () => {};
    const made = new Promise<void>((r) => {
      madeA = r;
    });
    const a = wA.begin(async (tx) => {
      await addNode(name, {}, tx);
      await addNode(pubName, {}, tx);
      madeA();
      await heldA;
    });
    await made;
    // A full change commits while A's notes are not committed: it deletes the notes it sees, not A's.
    await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node.vault as string}, 'principal', ${p.editor as string}, 'view')`;
    const v1 = await as(r1, p.viewer as string, look);
    const a1 = await as(r1, p.admin as string, look);
    const e1 = await as(r1, p.editor as string, look);
    expect(v1.paths).not.toContain(pubName);
    commitA();
    await a;
    const v2 = await as(r1, p.viewer as string, async (tx) => ({
      ...(await look(tx)),
      computed: (await tx`select current_setting('test.computed', true) as n`)[0]?.n,
    }));
    const a2 = await as(r1, p.admin as string, look);
    const e2 = await as(r1, p.editor as string, look);
    expect(v2.computed ?? '').toBe(''); // from the kept set and the notes, not a new computation
    expect(v2.paths).toContain(pubName);
    expect(v2.paths).not.toContain(name);
    expect(a2.paths).toContain(name);
    expect(e2.paths).toContain(name); // the editor holds a grant on vault
    for (const r of [v1, a1, e1, v2, a2, e2]) expect([r.same, r.same_rows]).toEqual([true, true]);
    await seed`delete from grants where node_id = ${node.vault as string} and grantee_id = ${p.editor as string}`;
    const e3 = await as(r1, p.editor as string, look);
    expect(e3.paths).not.toContain(name);
  });

  it('two changes under repeatable read and read committed at once: both count, whichever commits first', async () => {
    await seed`delete from readable_kept`;
    const r1 = open(database.appUrl);
    const w1 = open(database.url);
    const w2 = open(database.url);
    for (const first of ['rr', 'rc'] as const) {
      await as(r1, p.viewer as string, look); // a set is stored
      const gate = { rr: () => {}, rc: () => {} };
      const ready = { rr: () => {}, rc: () => {} };
      const made = {
        rr: new Promise<void>((r) => {
          ready.rr = r;
        }),
        rc: new Promise<void>((r) => {
          ready.rc = r;
        }),
      };
      const held = {
        rr: new Promise<void>((r) => {
          gate.rr = r;
        }),
        rc: new Promise<void>((r) => {
          gate.rc = r;
        }),
      };
      const tRR = w1.begin('isolation level repeatable read', async (tx) => {
        await tx`select 1`; // its snapshot
        await tx`update nodes set deleted_at = now() where id = ${node.ops as string}`; // no audit event: two at once fail by themselves
        ready.rr();
        await held.rr;
      });
      const tRC = w2.begin(async (tx) => {
        await tx`update nodes set deleted_at = now() where id = ${node.pub as string}`; // no audit event
        ready.rc();
        await held.rc;
      });
      await made.rr;
      await made.rc;
      const mid = await as(r1, p.viewer as string, look);
      expect(mid.paths).toContain('ops/runbook.md');
      expect(mid.paths).toContain('pub/sub/x.md');
      const second = first === 'rr' ? 'rc' : 'rr';
      gate[first]();
      await (first === 'rr' ? tRR : tRC);
      const one = await as(r1, p.viewer as string, look);
      gate[second]();
      await (second === 'rr' ? tRR : tRC);
      const both = await as(r1, p.viewer as string, look);
      expect(one.paths.includes('ops/runbook.md')).toBe(first !== 'rr');
      expect(one.paths.includes('pub/sub/x.md')).toBe(first !== 'rc');
      expect(both.paths).not.toContain('ops/runbook.md');
      expect(both.paths).not.toContain('pub/sub/x.md');
      for (const r of [mid, one, both]) expect([r.same, r.same_rows]).toEqual([true, true]);
      await seed`update nodes set deleted_at = null where id in (${node.pub as string}, ${node.ops as string})`;
    }
  });

  it('a session cannot widen what is kept: a cursor and settings of its own reach no other transaction', async () => {
    await seed`delete from readable_kept`;
    const bad = open(database.appUrl);
    const good = open(database.appUrl);
    const everything = (
      await seed`select array_agg(id order by id)::text as ids from nodes where workspace_id = ${ws}`
    )[0]?.ids as string;
    await as(bad, p.viewer as string, async (tx) => {
      // The cursor and key a session can make by hand (its own transaction only).
      await tx`select set_config('app.readable_stored', 'off', true), set_config('app.readable_written', 'off', true),
                      set_config('app.readable_per_request', 'on', true),
                      set_config('app.readable_sorted_key', ${`${ws} ${p.viewer as string} request`}, true)`;
      await tx.unsafe(
        `declare readable_node_ids_sorted scroll cursor for select '${everything}'::uuid[]`,
      );
      const forged = await look(tx);
      // The session that plants a cursor and its key reads by it, in this transaction only.
      expect(forged.paths).toContain('vault/secret.md');
    });
    const rows = await kept();
    const honest = await as(good, p.viewer as string, look);
    expect(honest.paths).not.toContain('vault/secret.md');
    expect([honest.same, honest.same_rows]).toEqual([true, true]);
    expect(rows).toEqual([]); // the planted set was stored nowhere
  });

  it('the same person in two roles of caller: a board, an agent of theirs, another workspace', async () => {
    await seed`delete from readable_kept`;
    const c = open(database.appUrl);
    const plain = await as(c, p.admin as string, look);
    const board = await as(c, p.admin as string, look, { board: true });
    expect(plain.paths).toContain('vault/secret.md');
    expect(board.paths).not.toContain('vault/secret.md'); // a board is an editor
    const board2 = await as(c, p.admin as string, look, { board: true });
    expect(board2.paths).toEqual(board.paths);
    const elsewhere = await as(c, p.other as string, look, { workspace: ws2 });
    expect(elsewhere.paths).toEqual([]);
    // A person who is no member of this workspace, asked for under it.
    const cross = await as(c, p.other as string, look);
    expect(cross.paths).toEqual([]);
    for (const r of [plain, board, board2, elsewhere, cross])
      expect([r.same, r.same_rows]).toEqual([true, true]);
    const callers = (await seed`select distinct caller from readable_kept`).map(
      (r) => r.caller as string,
    );
    expect(new Set(callers).size).toBe(callers.length);
    expect(callers.filter((x) => x.endsWith(' board')).length).toBe(1);
  });
});

// Readers of five callers and writers of every kind at once. Each reader statement compares, under
// its one snapshot, the kept path with a fresh computation and with what the policy on nodes shows.
const pick = <T>(of: T[]): T => of[Math.floor(Math.random() * of.length)] as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Four readers beside three writers until `enough`, or for 40 seconds. The writers begin one change
 * for every `every` statements of the readers, so how often a set is ended does not hang on how fast
 * the machine is.
 */
async function stress(
  enough: (stats: { statements: number; wrong: number }) => boolean,
  every: number,
  only?: string[],
) {
  const stats = { statements: 0, computed: 0, wrong: 0, wrongRows: 0, writes: 0 };
  const deadline = Date.now() + 40_000;
  const running = () => Date.now() < deadline && !enough(stats);
  let due = 0; // the readers' statement at which the next change begins
  const people = ['admin', 'editor', 'viewer', 'viewer2', 'stranger'];
  const reader = async () => {
    const c = open(database.appUrl);
    while (running()) {
      const name = pick(people);
      const board = name === 'admin' && Math.random() < 0.3;
      const rr = Math.random() < 0.15;
      await as(
        c,
        p[name] as string,
        async (tx) => {
          if (Math.random() < 0.5)
            await tx`select set_config('app.readable_per_request', 'changes', true)`;
          const n = 1 + Math.floor(Math.random() * 5);
          for (let k = 0; k < n; k += 1) {
            const [row] = await tx`
              select readable_node_ids() = test_now() as same,
                     (select coalesce(array_agg(n.id order by n.id), '{}') from nodes n) = test_now() as same_rows`;
            stats.statements += 1;
            if (!row?.same) stats.wrong += 1;
            if (!row?.same_rows) stats.wrongRows += 1;
            if (Math.random() < 0.5) await sleep(Math.random() * 15);
          }
          const [done] =
            await tx`select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`;
          stats.computed += done?.n as number;
        },
        { board, options: rr ? 'isolation level repeatable read' : '' },
      );
    }
    await c.end({ timeout: 5 });
  };
  const ops: Record<string, (tx: postgres.TransactionSql) => Promise<unknown>> = {
    grantGive: (tx) => tx`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select ${ws}, (select id from nodes where workspace_id = ${ws} and kind = 'folder' and deleted_at is null order by random() limit 1),
             'principal', ${p[pick(['viewer', 'viewer2', 'stranger', 'editor'])] as string}, 'view'
      on conflict do nothing`,
    grantGroup: (tx) => tx`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select ${ws}, (select id from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1), 'group', ${team}, 'view'
      on conflict do nothing`,
    grantTake: (tx) =>
      tx`delete from grants where ctid in (select ctid from grants where workspace_id = ${ws} order by random() limit 1)`,
    groupJoin: (tx) => tx`
      insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${p[pick(['viewer', 'viewer2', 'stranger'])] as string})
      on conflict do nothing`,
    groupLeave: (tx) =>
      tx`delete from group_members where ctid in (select ctid from group_members where workspace_id = ${ws} order by random() limit 1)`,
    role: (tx) =>
      tx`update workspace_members set role = ${pick(['viewer', 'editor', 'admin'])} where workspace_id = ${ws} and principal_id = ${p[pick(['viewer', 'viewer2', 'editor'])] as string}`,
    memberOut: (tx) =>
      tx`delete from workspace_members where workspace_id = ${ws} and principal_id = ${p.viewer2 as string}`,
    memberIn: (tx) =>
      tx`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${p.viewer2 as string}, 'viewer') on conflict do nothing`,
    file: (tx) => tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
      select ${ws}, f.id, 'file', 'n.md', f.path || '/' || gen_random_uuid() || '.md', f.ancestors || f.id, ${p.admin as string}, 'workspace', 1
        from (select * from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1) f`,
    folder: (tx) => tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      select ${ws}, f.id, 'folder', 'd', f.path || '/' || gen_random_uuid(), f.ancestors || f.id, ${p.admin as string}, 'workspace',
             ${pick(['open', 'open', 'restricted'])}, 'inherit'
        from (select * from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1) f`,
    fileDeleted: (tx) => tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version, deleted_at)
      select ${ws}, f.id, 'file', 'n.md', f.path || '/' || gen_random_uuid() || '.md', f.ancestors || f.id, ${p.admin as string}, 'workspace', 1, now()
        from (select * from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1) f`,
    otherWorkspace: (tx) => tx`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
      values (${ws2}, 'folder', 'o', ${randomUUID()}, ${p.other as string}, 'workspace', ${pick(['open', 'restricted'])}, 'inherit')`,
    many: (tx) => tx`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
      select ${ws}, ${node.pub as string}, 'file', 'm.md', 'pub/' || gen_random_uuid() || '.md', array[${node.pub as string}::uuid], ${p.admin as string}, 'workspace', 1
        from generate_series(1, ${pick([3, 30, 70])})`,
    restrict: (tx) => tx`
      update nodes set access = case when access = 'open' then 'restricted' else 'open' end
       where id = (select id from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1)`,
    softDelete: (tx) => tx`
      update nodes set deleted_at = case when deleted_at is null then now() end
       where id = (select id from nodes where workspace_id = ${ws} and path not in ('pub', 'notes', 'ops', 'vault') order by random() limit 1)`,
    hardDelete: (tx) =>
      tx`delete from nodes where id = (select id from nodes n where workspace_id = ${ws} and kind = 'file' and name in ('n.md', 'm.md') order by random() limit 1)`,
    move: (tx) => tx`
      update nodes n set parent_id = f.id, ancestors = f.ancestors || f.id, path = f.path || '/' || gen_random_uuid() || '.md'
        from (select * from nodes where workspace_id = ${ws} and kind = 'folder' order by random() limit 1) f
       where n.id = (select id from nodes where workspace_id = ${ws} and kind = 'file' order by random() limit 1)`,
    owner: (tx) => tx`
      update nodes set owner_principal_id = ${p[pick(['viewer', 'admin'])] as string}
       where id = (select id from nodes where workspace_id = ${ws} and kind = 'file' order by random() limit 1)`,
    version: (tx) => tx`
      update nodes set current_version = coalesce(current_version, 0) + 1, updated_at = now()
       where id = (select id from nodes where workspace_id = ${ws} and kind = 'file' order by random() limit 1)`,
  };
  const names = only ?? Object.keys(ops);
  const ROLLBACK = new Error('rollback');
  const writer = async () => {
    const c = open(database.url);
    while (running()) {
      if (stats.statements < due) {
        await sleep(2);
        continue;
      }
      due += every;
      const kind = pick(names);
      const end = Math.random();
      try {
        await c.begin(Math.random() < 0.2 ? 'isolation level repeatable read' : '', async (tx) => {
          if (Math.random() < 0.15) {
            // A change undone to a savepoint, then another one that stays.
            await tx
              .savepoint(async (sp) => {
                await (ops[pick(names)] as (tx: postgres.TransactionSql) => Promise<unknown>)(sp);
                throw ROLLBACK;
              })
              .catch((e) => {
                if (e !== ROLLBACK) throw e;
              });
          }
          await (ops[kind] as (tx: postgres.TransactionSql) => Promise<unknown>)(tx);
          if (Math.random() < 0.3)
            await (ops[pick(names)] as (tx: postgres.TransactionSql) => Promise<unknown>)(tx);
          if (Math.random() < 0.5) await sleep(Math.random() * 25); // open beside the readers
          if (end < 0.15) throw ROLLBACK;
        });
        stats.writes += 1;
      } catch {
        // Rolled back, or refused as two writers at once are: a deadlock, a name taken twice.
      }
    }
    await c.end({ timeout: 5 });
  };
  await Promise.all([reader(), reader(), reader(), reader(), writer(), writer(), writer()]);
  return stats;
}

describe('every statement of every reader, beside writers of every kind', () => {
  it('agrees with a fresh computation under its own snapshot', async () => {
    await seed`delete from readable_kept`;
    const stats = await stress((now) => now.statements >= 1_500, 2);
    expect(stats.statements).toBeGreaterThan(500);
    expect(stats.writes).toBeGreaterThan(100);
    expect(stats.computed).toBeLessThan(stats.statements); // the kept path was really taken
    expect([stats.wrong, stats.wrongRows]).toEqual([0, 0]);
  }, 60_000);

  it('agrees when changes are rare enough for most statements to take a kept set', async () => {
    await seed`delete from readable_kept`;
    const stats = await stress((now) => now.statements >= 1_000, 16);
    expect(stats.writes).toBeGreaterThan(10);
    expect(stats.computed).toBeLessThan(stats.statements / 2);
    expect([stats.wrong, stats.wrongRows]).toEqual([0, 0]);
  }, 60_000);

  it('and the same run sees a planted fault: the trigger on grants switched off', async () => {
    await seed`delete from readable_kept`;
    await seed`alter table grants disable trigger grants_access_changed`;
    try {
      const stats = await stress((now) => now.wrong > 0, 2, [
        'grantGive',
        'grantTake',
        'grantGroup',
        'version',
        'file',
      ]);
      expect(stats.wrong + stats.wrongRows).toBeGreaterThan(0);
    } finally {
      await seed`alter table grants enable trigger grants_access_changed`;
      await seed`insert into access_changes default values`;
    }
  }, 60_000);
});

describe('the roles that write', () => {
  it('leave a row by every statement they may run, one that changes no row too', async () => {
    const statements = {
      'insert nodes': `insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
                       select '${ws}', 'folder', 'z', 'z', '${p.admin}', 'workspace', 'restricted', 'inherit' where false`,
      'update nodes': 'update nodes set deleted_at = now() where false',
      'delete grants': 'delete from grants where false',
      'delete group_members': 'delete from group_members where false',
      'update workspace_members': 'update workspace_members set role = role where false',
    };
    // Each role by its own sign-in: only a superuser may take another's place with `set role`.
    const roles = {
      onebrain_owner: database.url,
      onebrain_app: database.appUrl,
      onebrain_loop: database.loopUrl,
      onebrain_worker: database.workerUrl,
    };
    const left: Record<string, unknown[]> = {};
    for (const [role, url] of Object.entries(roles)) {
      const c = open(url);
      left[role] = [];
      for (const statement of Object.values(statements)) {
        const outcome = await c
          .begin(async (tx) => {
            if (role === 'onebrain_owner') await tx`set local role onebrain_owner`;
            await tx`select set_config('app.workspace_id', ${ws}, true), set_config('app.principal_id', ${p.admin as string}, true), set_config('app.acts_as', ${p.admin as string}, true)`;
            await tx.unsafe(statement);
            return (await tx`select pg_current_xact_id()::text as xid`)[0]?.xid as string;
          })
          .then(
            async (xid) =>
              (
                await seed`select count(*)::int as n from access_changes where xid = ${xid}::text::xid8`
              )[0]?.n,
            (e: { code?: string }) => e.code ?? 'error',
          );
        left[role]?.push(outcome);
      }
    }
    // Rows left, in the order of the statements, or Postgres's refusal. An insert of no node adds none.
    expect(left).toEqual({
      onebrain_owner: [0, 1, 1, 1, 1],
      onebrain_app: [0, 1, 1, 1, 1],
      onebrain_loop: [0, 1, '42501', '42501', '42501'],
      onebrain_worker: ['42501', '42501', '42501', '42501', '42501'],
    });
  });
});
