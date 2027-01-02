// DEV-20542: memory_counts and its triggers (sql/345-memory-counts.sql), which count the open
// memories only (sql/372-memory-counts-open.sql, DEV-32610). The sums stay exact
// through every kind of statement, a statement adds one row per key, the first fill counts each
// memory once whatever is written around its pages, the fold keeps the sums, and a count shows
// only to who may list the memories it counts.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let a: Caller; // the admin of workspace a
let viewer: Caller; // a viewer of a
let b: Caller; // the admin of another workspace
let open: string; // an open folder of a
let secret: string; // a restricted folder of a: the admin alone reads it

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);

const folder = async (of: Caller, name: string, access: 'open' | 'restricted') => {
  const [row] = await admin.$client`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, access)
    values (${of.workspaceId}, 'folder', ${name}, ${name}, '{}'::uuid[], ${of.principalId}, ${access})
    returning id`;
  return row?.id as string;
};
type Place = { folder?: string; owner?: string };
const memory = async (
  of: Caller,
  place: Place,
  more: { status?: string; kind?: string | null } = {},
) => {
  const [row] = await admin.$client`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key, status, kind)
    values (${of.workspaceId}, ${place.folder ?? null}, ${place.owner ?? null}, '\\x00',
            ${of.principalId}, ${randomUUID()}, ${more.status ?? 'unreviewed'}, ${more.kind ?? null})
    returning id`;
  return row?.id as string;
};

/** `place status kind` -> count, from the counts' sums. */
const counted = async (workspaceId: string) => {
  const rows = await admin.$client`
    select coalesce(folder_node_id::text, 'private:' || owner_principal_id::text) as place,
           status, kind, sum(count)::int as count
      from memory_counts where workspace_id = ${workspaceId}
     group by 1, 2, 3 having sum(count) <> 0`;
  return Object.fromEntries(rows.map((r) => [`${r.place} ${r.status} ${r.kind}`, r.count]));
};
/** The same from the open memories themselves: what the sums must say. */
const actual = async (workspaceId: string) => {
  const rows = await admin.$client`
    select coalesce(folder_node_id::text, 'private:' || owner_principal_id::text) as place,
           status, coalesce(kind, 'fact') as kind, count(*)::int as count
      from memories where workspace_id = ${workspaceId} and (access_keys is null or access_keys = '{}')
     group by 1, 2, 3`;
  return Object.fromEntries(rows.map((r) => [`${r.place} ${r.status} ${r.kind}`, r.count]));
};
const rowCount = async (workspaceId: string) => {
  const [row] = await admin.$client`
    select count(*)::int as n from memory_counts where workspace_id = ${workspaceId}`;
  return row?.n as number;
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'vi', 'vi@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${user?.id}, 'viewer')`;
  viewer = { ...a, principalId: user?.id, actsAs: user?.id, role: 'viewer', displayName: 'vi' };
  open = await folder(a, 'open', 'open');
  secret = await folder(a, 'secret', 'restricted');
});

afterAll(async () => {
  await database?.drop();
});

describe('the triggers', () => {
  it('count an insert, a status change, a move, a kind and a delete, exactly', async () => {
    const one = await memory(a, { folder: open });
    const two = await memory(a, { folder: open }, { kind: 'decision' });
    const mine = await memory(a, { owner: a.principalId });
    expect(await counted(a.workspaceId)).toEqual({
      [`${open} unreviewed fact`]: 1,
      [`${open} unreviewed decision`]: 1,
      [`private:${a.principalId} unreviewed fact`]: 1,
    });

    await admin.$client`update memories set status = 'accepted' where id = ${one}`;
    await admin.$client`update memories set folder_node_id = ${secret} where id = ${two}`;
    await admin.$client`
      update memories set folder_node_id = ${open}, owner_principal_id = null where id = ${mine}`;
    await admin.$client`update memories set kind = 'event' where id = ${mine}`;
    expect(await counted(a.workspaceId)).toEqual({
      [`${open} accepted fact`]: 1,
      [`${secret} unreviewed decision`]: 1,
      [`${open} unreviewed event`]: 1,
    });

    await admin.$client`delete from memories where id = ${mine}`;
    expect(await counted(a.workspaceId)).toEqual(await actual(a.workspaceId));
    expect(await counted(a.workspaceId)).toEqual({
      [`${open} accepted fact`]: 1,
      [`${secret} unreviewed decision`]: 1,
    });
  });

  it('add one row per key for a statement of many memories, and none for an update that changes no count', async () => {
    for (let i = 0; i < 3; i++) await memory(b, { owner: b.principalId });
    const before = await rowCount(b.workspaceId);
    await admin.$client`
      update memories set status = 'archived', archived_at = now(), prior_status = status
       where workspace_id = ${b.workspaceId}`;
    // What left unreviewed, and what came to archived.
    expect((await rowCount(b.workspaceId)) - before).toBe(2);
    expect(await counted(b.workspaceId)).toEqual({
      [`private:${b.principalId} archived fact`]: 3,
    });

    const settled = await rowCount(b.workspaceId);
    await admin.$client`
      update memories set targeted_at = now(), source_tier = 3 where workspace_id = ${b.workspaceId}`;
    expect(await rowCount(b.workspaceId)).toBe(settled);
  });

  it('roll back with the statement that changed the memories', async () => {
    const before = await counted(a.workspaceId);
    await admin.$client
      .begin(async (tx) => {
        await tx`
          insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
          values (${a.workspaceId}, ${open}, '\\x00', ${a.principalId}, ${randomUUID()})`;
        throw new Error('undo');
      })
      .catch(() => undefined);
    expect(await counted(a.workspaceId)).toEqual(before);
  });
});

describe('a memory with access keys', () => {
  const key = randomUUID(); // a rule's or a person's id: the triggers ask only whether there is one
  const setKeys = (id: string, keys: string[] | null) => admin.$client`
    update memories set access_keys = ${keys && `{${keys.join(',')}}`}::uuid[] where id = ${id}`;
  let d: Caller;
  let shelf: string;
  let desk: string;

  beforeAll(async () => {
    d = await seed(admin, 'd');
    shelf = await folder(d, 'shelf', 'open');
    desk = await folder(d, 'desk', 'open');
  });

  it('is counted only while it has none, by the statement that changes them', async () => {
    const one = await memory(d, { folder: shelf });
    await memory(d, { folder: shelf });
    await setKeys(one, [key]);
    expect(await counted(d.workspaceId)).toEqual({ [`${shelf} unreviewed fact`]: 1 });

    // Hidden, it adds no row at all: not when its keys, its status or its folder change.
    const settled = await rowCount(d.workspaceId);
    await setKeys(one, [key, randomUUID()]);
    await admin.$client`update memories set status = 'accepted' where id = ${one}`;
    await admin.$client`update memories set folder_node_id = ${desk} where id = ${one}`;
    expect(await rowCount(d.workspaceId)).toBe(settled);

    // Checked and found free: counted where and as it is now.
    await setKeys(one, []);
    expect(await counted(d.workspaceId)).toEqual({
      [`${shelf} unreviewed fact`]: 1,
      [`${desk} accepted fact`]: 1,
    });
    const free = await rowCount(d.workspaceId);
    await setKeys(one, null);
    expect(await rowCount(d.workspaceId)).toBe(free);

    // One statement changes the keys and all the rest: the old place loses it, the new one gets none.
    await admin.$client`
      update memories set access_keys = array[${key}]::uuid[], status = 'unreviewed', kind = 'event',
                          folder_node_id = ${shelf} where id = ${one}`;
    expect(await counted(d.workspaceId)).toEqual({ [`${shelf} unreviewed fact`]: 1 });
    await admin.$client`
      update memories set access_keys = null, folder_node_id = ${desk} where id = ${one}`;
    expect(await counted(d.workspaceId)).toEqual({
      [`${shelf} unreviewed fact`]: 1,
      [`${desk} unreviewed event`]: 1,
    });
    expect(await counted(d.workspaceId)).toEqual(await actual(d.workspaceId));
  });

  it('adds no row when it is saved or deleted with keys', async () => {
    const before = await rowCount(d.workspaceId);
    const [hidden] = await admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            access_keys)
      values (${d.workspaceId}, ${shelf}, '\\x00', ${d.principalId}, ${randomUUID()},
              array[${key}]::uuid[]) returning id`;
    await admin.$client`delete from memories where id = ${hidden?.id}`;
    expect(await rowCount(d.workspaceId)).toBe(before);
  });

  it('takes 500 out, and puts them back, with one row a statement', async () => {
    await admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      select ${d.workspaceId}, ${desk}, '\\x00', ${d.principalId}, 'bulk ' || i
        from generate_series(1, 500) as i`;
    const before = await counted(d.workspaceId);
    expect(before[`${desk} unreviewed fact`]).toBe(500);
    const rows = await rowCount(d.workspaceId);
    await admin.$client`
      update memories set access_keys = array[${key}]::uuid[]
       where workspace_id = ${d.workspaceId} and dedupe_key like 'bulk %'`;
    expect((await rowCount(d.workspaceId)) - rows).toBe(1);
    expect(await counted(d.workspaceId)).toEqual(await actual(d.workspaceId));
    await admin.$client`
      update memories set access_keys = '{}'
       where workspace_id = ${d.workspaceId} and dedupe_key like 'bulk %'`;
    expect((await rowCount(d.workspaceId)) - rows).toBe(2);
    expect(await counted(d.workspaceId)).toEqual(before);
  });

  it('is left out by the first fill, and counted when it opens behind the cursor', async () => {
    await admin.$client`delete from memories where workspace_id = ${d.workspaceId}`;
    await admin.$client`delete from memory_counts where workspace_id = ${d.workspaceId}`;
    await admin.$client`insert into memory_count_fills (workspace_id) values (${d.workspaceId})`;
    // Not one of them is counted yet: the fill has not begun.
    for (let i = 0; i < 6; i++) await memory(d, { folder: shelf });
    const ids = (
      await admin.$client`select id from memories where workspace_id = ${d.workspaceId} order by id`
    ).map((row) => row.id as string);
    await setKeys(ids[0] as string, [key]);
    await setKeys(ids[2] as string, [key]);
    await setKeys(ids[4] as string, [key]);
    const page = async () => {
      const [row] = await withWorkspaceWorker(worker, d.workspaceId, (tx) =>
        tx.execute<{ counted: number; done: boolean }>(
          sql`select * from memory_counts_fill(${d.workspaceId}::uuid, 3)`,
        ),
      );
      return row;
    };
    expect(await counted(d.workspaceId)).toEqual({});
    expect(await page()).toMatchObject({ done: false });
    expect(await counted(d.workspaceId)).toEqual({ [`${shelf} unreviewed fact`]: 1 });
    // One the fill has passed opens, and one it has not reached yet.
    await setKeys(ids[0] as string, []);
    await setKeys(ids[4] as string, []);
    expect(await counted(d.workspaceId)).toEqual({ [`${shelf} unreviewed fact`]: 2 });
    for (let last = await page(); !last?.done; ) last = await page();
    expect(await counted(d.workspaceId)).toEqual({ [`${shelf} unreviewed fact`]: 5 });
    expect(await counted(d.workspaceId)).toEqual(await actual(d.workspaceId));
  });
});

describe('who reads a count', () => {
  const seenBy = async (caller: Caller) => {
    const rows = await as(caller, (tx) =>
      tx.execute<{ place: string }>(sql`
        select distinct coalesce(folder_node_id::text, 'private') as place from memory_counts`),
    );
    return rows.map((row) => row.place).sort();
  };

  it('a folder row shows to the folder readers, a private row to its owner', async () => {
    await memory(a, { owner: a.principalId });
    expect(await seenBy(a)).toEqual([open, secret, 'private'].sort());
    // The viewer reads the open folder only: not the restricted one, not the admin's own.
    expect(await seenBy(viewer)).toEqual([open]);
    // Another workspace's admin sees their own workspace's rows alone.
    expect(await seenBy(b)).toEqual(['private']);
  });

  it('nobody writes a count but the triggers', async () => {
    const write = (statement: ReturnType<typeof sql>) =>
      outcome(as(a, (tx) => tx.execute(statement)));
    expect(
      await write(sql`
        insert into memory_counts (workspace_id, folder_node_id, status, kind, count)
        values (${a.workspaceId}, ${open}, 'accepted', 'fact', 5)`),
    ).toBe(DENIED);
    expect(await write(sql`update memory_counts set count = 0`)).toBe(DENIED);
    expect(await write(sql`delete from memory_counts`)).toBe(DENIED);
    expect(await write(sql`select * from memory_count_fills`)).toBe(DENIED);
    expect(await write(sql`select memory_counts_compact()`)).toBe(DENIED);
    expect(
      await outcome(
        withWorkspaceWorker(worker, a.workspaceId, (tx) =>
          tx.execute(sql`select * from memory_counts`),
        ),
      ),
    ).toBe(DENIED);
  });
});

describe('the first fill', () => {
  let c: Caller;
  let box: string;
  const page = async (limit: number) => {
    const [row] = await withWorkspaceWorker(worker, c.workspaceId, (tx) =>
      tx.execute<{ counted: number; done: boolean }>(
        sql`select * from memory_counts_fill(${c.workspaceId}::uuid, ${limit})`,
      ),
    );
    return row as { counted: number; done: boolean };
  };

  beforeAll(async () => {
    c = await seed(admin, 'c');
    box = await folder(c, 'box', 'open');
    // Memories from before the triggers: written with the count trigger off, so nothing counted
    // them. Turning one trigger off takes the table's owner, not a superuser, so this runs in CI's
    // job without one too (DEV-20381), where session_replication_role is refused.
    await admin.$client.begin(async (tx) => {
      await tx`alter table memories disable trigger memories_count_insert`;
      for (let i = 0; i < 7; i++) {
        await tx`
          insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
          values (${c.workspaceId}, ${box}, '\\x00', ${c.principalId}, ${randomUUID()})`;
      }
      await tx`alter table memories enable trigger memories_count_insert`;
    });
    await admin.$client`insert into memory_count_fills (workspace_id) values (${c.workspaceId})`;
  });

  it('lists the workspace as pending, for the worker alone', async () => {
    const pending = await worker.execute<{ id: string }>(
      sql`select memory_count_fills_pending() as id`,
    );
    expect(pending.map((row) => row.id)).toEqual([c.workspaceId]);
    expect(await outcome(as(c, (tx) => tx.execute(sql`select memory_count_fills_pending()`)))).toBe(
      DENIED,
    );
    // Only for the transaction's own workspace.
    expect(
      await outcome(
        withWorkspaceWorker(worker, a.workspaceId, (tx) =>
          tx.execute(sql`select * from memory_counts_fill(${c.workspaceId}::uuid, 10)`),
        ),
      ),
    ).toBe(FORBIDDEN);
  });

  it('counts every memory once, whatever is written before, between and after its pages', async () => {
    const ids = (
      await admin.$client`
        select id from memories where workspace_id = ${c.workspaceId} order by id`
    ).map((row) => row.id as string);
    // Before the first page: nothing is counted yet, so these writes add nothing.
    await admin.$client`update memories set status = 'accepted' where id = ${ids[6] as string}`;
    await memory(c, { folder: box }, { kind: 'decision' });
    expect(await counted(c.workspaceId)).toEqual({});

    expect(await page(3)).toEqual({ counted: 3, done: false });
    // Between pages: one the fill passed (counted by its trigger), one it has not reached.
    await admin.$client`update memories set status = 'accepted' where id = ${ids[0] as string}`;
    await admin.$client`update memories set kind = 'event' where id = ${ids[5] as string}`;
    await admin.$client`delete from memories where id = ${ids[1] as string}`;
    await admin.$client`delete from memories where id = ${ids[4] as string}`;
    await memory(c, { folder: box });

    let last = await page(3);
    while (!last.done) last = await page(3);
    expect(await counted(c.workspaceId)).toEqual(await actual(c.workspaceId));

    // After it: every change counts, and a second fill does nothing.
    await memory(c, { folder: box });
    await admin.$client`update memories set status = 'retired' where id = ${ids[2] as string}`;
    expect(await page(3)).toEqual({ counted: 0, done: true });
    expect(await counted(c.workspaceId)).toEqual(await actual(c.workspaceId));
    expect(
      (await worker.execute<{ id: string }>(sql`select memory_count_fills_pending() as id`)).length,
    ).toBe(0);
  });

  it('folds a key into one row, keeps every sum and drops a key at zero', async () => {
    const gone = await memory(c, { owner: c.principalId });
    await admin.$client`delete from memories where id = ${gone}`;
    const before = await counted(c.workspaceId);
    expect(await rowCount(c.workspaceId)).toBeGreaterThan(Object.keys(before).length);
    const [removed] = await worker.execute<{ n: number }>(sql`select memory_counts_compact() as n`);
    expect(removed?.n).toBeGreaterThan(0);
    expect(await counted(c.workspaceId)).toEqual(before);
    expect(await rowCount(c.workspaceId)).toBe(Object.keys(before).length);
    // Nothing left to fold.
    const [again] = await worker.execute<{ n: number }>(sql`select memory_counts_compact() as n`);
    expect(again?.n).toBe(0);
  });

  it('a workspace with memories is still deleted', async () => {
    await admin.$client`delete from workspaces where id = ${c.workspaceId}`;
    expect(await rowCount(c.workspaceId)).toBe(0);
  });
});

describe('set_capture_sessions and set_capture_quiet_minutes (DEV-34294)', () => {
  const read = async () => {
    const [row] = await admin.$client`
      select capture_sessions as which, capture_quiet_minutes as minutes
        from workspaces where id = ${a.workspaceId}`;
    return [row?.which, row?.minutes];
  };
  const set = (caller: Caller, which: string | null, minutes: number | null) =>
    Promise.all([
      outcome(
        as(caller, (tx) =>
          tx.execute(sql`select set_capture_sessions(${a.workspaceId}::uuid, ${which}::text)`),
        ),
      ),
      outcome(
        as(caller, (tx) =>
          tx.execute(
            sql`select set_capture_quiet_minutes(${a.workspaceId}::uuid, ${minutes}::integer)`,
          ),
        ),
      ),
    ]);

  it('both are unset until an admin who is a person sets them, and take no odd value', async () => {
    expect(await read()).toEqual([null, null]);
    for (const caller of [viewer, b]) {
      expect(await set(caller, 'all', 10)).toEqual([FORBIDDEN, FORBIDDEN]);
    }
    expect(await read()).toEqual([null, null]);
    expect(await set(a, 'all', 10)).toEqual(['ok', 'ok']);
    expect(await read()).toEqual(['all', 10]);
    expect(await set(a, 'some', 0)).not.toContain('ok');
    expect(await read()).toEqual(['all', 10]);
    expect(await set(a, null, null)).toEqual(['ok', 'ok']);
    expect(await read()).toEqual([null, null]);
  });
});

describe('agents_may_widen', () => {
  const read = async () => {
    const [row] = await admin.$client`
      select agents_may_widen as "on" from workspaces where id = ${a.workspaceId}`;
    return row?.on as boolean;
  };

  it('is off until an admin sets it, and only a person who is an admin may', async () => {
    expect(await read()).toBe(false);
    const set = (caller: Caller, on: boolean) =>
      outcome(
        as(caller, (tx) =>
          tx.execute(sql`select set_agents_may_widen(${a.workspaceId}::uuid, ${on})`),
        ),
      );
    expect(await set(viewer, true)).toBe(FORBIDDEN);
    expect(await set(b, true)).toBe(FORBIDDEN);
    expect(await read()).toBe(false);
    expect(await set(a, true)).toBe('ok');
    expect(await read()).toBe(true);
    // The API role may only read workspaces: a bare update changes no row or is refused.
    await as(a, (tx) =>
      tx.execute(sql`update workspaces set agents_may_widen = false where id = ${a.workspaceId}`),
    ).catch(() => undefined);
    expect(await read()).toBe(true);
    expect(await set(a, false)).toBe('ok');
    expect(await read()).toBe(false);
  });
});
