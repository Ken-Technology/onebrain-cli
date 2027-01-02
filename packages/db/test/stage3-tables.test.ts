// The Stage 3 tables (drizzle/0010_web_stage3_tables.sql) and their policies
// (sql/103-stage3-tables.sql): what the migration holds, what each table refuses, who may read
// and write each row, and that a purge and a workspace delete still take everything with them.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const NEW_TABLES = [
  'activity_cursor',
  'activity_daily',
  'file_blobs',
  'folder_reviewers',
  'node_meta',
];
const NODE_TABLES = ['file_blobs', 'node_meta', 'folder_reviewers'];
const PDF = 'application/pdf';
const DENIED = '42501'; // permission denied, and a row the policy's with check refuses
const CHECK = '23514';
const UNIQUE = '23505';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let a: Caller; // the admin of workspace a
let editor: Caller; // an editor of a, with a view grant on the restricted folder `locked`
let viewer: Caller; // a viewer of a
let b: Caller; // the admin of another workspace
const ids = new Map<string, string>(); // path -> node id, in workspace a
const at = (path: string) => ids.get(path) as string;
const pathOf = (nodeId: string) => [...ids].find(([, id]) => id === nodeId)?.[0] ?? nodeId;

/** 'ok', or the SQLSTATE the statement failed with. */
const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);
const asWorker = <T>(run: (tx: Tx) => Promise<T>) =>
  withWorkspaceWorker(worker, a.workspaceId, run);
/** The paths whose rows `caller` sees in `table`, sorted. No join: a join would hide a leaked row. */
const seen = async (caller: Caller, table: string) => {
  const rows = await as(caller, (tx) =>
    tx.execute<{ node_id: string }>(sql`select node_id from ${sql.identifier(table)}`),
  );
  return [...new Set(rows.map((row) => pathOf(row.node_id)))].sort();
};
/** What one statement does for `caller`: 'ok' or its SQLSTATE. */
const tried = (caller: Caller, statement: ReturnType<typeof sql>) =>
  outcome(as(caller, (tx) => tx.execute(statement)));
/** How many rows a statement that ends in `returning` changed. */
const changed = async (caller: Caller, statement: ReturnType<typeof sql>) =>
  (await as(caller, (tx) => tx.execute(statement))).length;
const workerTried = (statement: ReturnType<typeof sql>) =>
  outcome(asWorker((tx) => tx.execute(statement)));

const member = async (name: string, role: 'editor' | 'viewer'): Promise<Caller> => {
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${user?.id}, ${role})`;
  return {
    ...a,
    principalId: user?.id,
    actsAs: user?.id,
    displayName: name,
    email: `${name}@test`,
    role,
  };
};
/** A node written as the superuser, in agreement with its parent (path, ancestors). */
const node = async (
  kind: 'folder' | 'file',
  path: string,
  access: 'open' | 'restricted' | null = null,
) => {
  const parts = path.split('/');
  const parent = parts.length > 1 ? at(parts.slice(0, -1).join('/')) : null;
  const [row] = await admin.$client`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, access, current_version)
    values (${a.workspaceId}, ${parent}, ${kind}, ${parts.at(-1) as string}, ${path},
            ${parent ? `{${parent}}` : '{}'}::uuid[], ${a.principalId}, ${access}, ${kind === 'file' ? 1 : null})
    returning id`;
  ids.set(path, row?.id);
};
const meta = (path: string) => admin.$client`
  insert into node_meta (node_id, workspace_id, tags, updated_by)
  values (${at(path)}, ${a.workspaceId}, '{policy}', ${a.principalId})`;
const blob = (path: string, version: number) => admin.$client`
  insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
  values (${a.workspaceId}, ${at(path)}, ${version}, ${PDF}, 9, 'hash',
          ${`${a.workspaceId}/${randomUUID()}`}, ${a.principalId})`;
const reviewer = (path: string) => admin.$client`
  insert into folder_reviewers (workspace_id, node_id, principal_id, created_by)
  values (${a.workspaceId}, ${at(path)}, ${a.principalId}, ${a.principalId})`;
const activity = (workspaceId: string, actorId: string) => admin.$client`
  insert into activity_daily (workspace_id, day, kind, actor_id, via, count, last_at)
  values (${workspaceId}, '2026-11-18', 'file_read', ${actorId}, 'rest', 1, now())`;

// The statements a request would send, for whoever sends them.
const insertMeta = (path: string, workspaceId: string, by: Caller) => sql`
  insert into node_meta (node_id, workspace_id, tags, updated_by)
  values (${at(path)}, ${workspaceId}, '{x}', ${by.principalId})`;
const insertBlob = (path: string, version: number, workspaceId: string, by: Caller) => sql`
  insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
  values (${workspaceId}, ${at(path)}, ${version}, ${PDF}, 9, 'hash',
          ${`${workspaceId}/${randomUUID()}`}, ${by.principalId})`;
const insertReviewer = (path: string, workspaceId: string, who: Caller, by: Caller) => sql`
  insert into folder_reviewers (workspace_id, node_id, principal_id, created_by)
  values (${workspaceId}, ${at(path)}, ${who.principalId}, ${by.principalId})`;
/** The node a node_meta row is on now, and its tags, read as the superuser. */
const metaOf = async (path: string) =>
  (await admin.$client`select tags from node_meta where node_id = ${at(path)}`).map(
    (row) => row.tags as string[],
  );

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  editor = await member('ed', 'editor');
  viewer = await member('vi', 'viewer');
  await node('folder', 'handbook', 'open');
  await node('file', 'handbook/pto.md');
  await node('file', 'handbook/free.md'); // no rows: a place to write to
  await node('folder', 'secret', 'restricted'); // the admin alone
  await node('file', 'secret/plan.md');
  await node('folder', 'locked', 'restricted'); // the editor reads it and cannot write it
  await node('file', 'locked/note.md');
  await node('file', 'locked/empty.md');
  await node('folder', 'old', 'open'); // deleted, then purged, below
  await node('file', 'old/a.md');
  await admin.$client`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${a.workspaceId}, ${at('locked')}, 'principal', ${editor.principalId}, 'view')`;
  for (const path of ['handbook/pto.md', 'secret/plan.md', 'locked/note.md', 'old', 'old/a.md']) {
    await meta(path);
  }
  for (const path of ['handbook/pto.md', 'secret/plan.md', 'old/a.md']) await blob(path, 1);
  for (const path of ['handbook', 'secret', 'old']) await reviewer(path);
  await activity(a.workspaceId, a.principalId);
  await activity(b.workspaceId, b.principalId);
  await admin.$client`insert into activity_cursor (workspace_id, last_seq) values (${a.workspaceId}, 7)`;
});
afterAll(() => database?.drop());

describe('the migration', () => {
  const journal = JSON.parse(
    readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  ) as { entries: { idx: number; tag: string }[] };
  const tag = journal.entries.find((entry) => entry.idx === 10)?.tag;

  it('holds only the five new tables, their keys and indexes, and one ADD COLUMN on audit_events', () => {
    expect(tag).toBe('0010_web_stage3_tables');
    const statements = readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8')
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
    const fresh = NEW_TABLES.join('|');
    const allowed = [
      new RegExp(`^CREATE TABLE "(${fresh})" \\(`),
      new RegExp(`^ALTER TABLE "(${fresh})" ADD CONSTRAINT "\\w+" FOREIGN KEY `),
      new RegExp(`^CREATE (UNIQUE )?INDEX "\\w+" ON "(${fresh})" `),
      /^ALTER TABLE "audit_events" ADD COLUMN "via" text;$/,
    ];
    expect(statements.filter((s) => !allowed.some((pattern) => pattern.test(s)))).toEqual([]);
    expect(statements.filter((s) => s.startsWith('CREATE TABLE'))).toHaveLength(5);
    expect(statements.filter((s) => s.includes('"audit_events"'))).toHaveLength(1);
  });

  it('adds audit_events.via as nullable text, with no default, index or constraint', async () => {
    const columns = await admin.$client`
      select data_type, is_nullable, column_default from information_schema.columns
       where table_schema = 'public' and table_name = 'audit_events' and column_name = 'via'`;
    expect(columns.map((c) => ({ ...c }))).toEqual([
      { data_type: 'text', is_nullable: 'YES', column_default: null },
    ]);
    const attached = await admin.$client`
      select c.conname::text as name from pg_constraint c
        join pg_attribute x on x.attrelid = c.conrelid and x.attnum = any(c.conkey)
       where c.conrelid = 'audit_events'::regclass and x.attname = 'via'
      union all
      select i.indexrelid::regclass::text from pg_index i
        join pg_attribute x on x.attrelid = i.indrelid and x.attnum = any(i.indkey)
       where i.indrelid = 'audit_events'::regclass and x.attname = 'via'`;
    expect(attached.map((row) => row.name)).toEqual([]);
  });
});

describe('the five tables', () => {
  it('what the tables refuse', async () => {
    const free = at('handbook/free.md');
    const handbook = at('handbook');
    const ws = a.workspaceId;
    const me = a.principalId;
    expect(
      await outcome(admin.$client`
        insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
        values (${ws}, ${free}, 1, 'image/png', 9, 'hash', 'key', ${me})`),
    ).toBe(CHECK);
    expect(await outcome(blob('handbook/pto.md', 1))).toBe(UNIQUE);

    expect(
      await outcome(admin.$client`
        insert into node_meta (node_id, workspace_id, sensitivity, updated_by)
        values (${free}, ${ws}, 'restricted', ${me})`),
    ).toBe(CHECK);
    for (const [days, expected] of [
      [0, CHECK],
      [731, CHECK],
      [1, 'ok'],
      [730, 'ok'],
    ] as const) {
      expect(
        await outcome(admin.$client`
          insert into node_meta (node_id, workspace_id, review_every_days, updated_by)
          values (${free}, ${ws}, ${days}, ${me})`),
        `review_every_days ${days}`,
      ).toBe(expected);
      await admin.$client`delete from node_meta where node_id = ${free}`;
    }

    expect(
      await outcome(admin.$client`
        insert into folder_reviewers (workspace_id, node_id, created_by)
        values (${ws}, ${handbook}, ${me})`),
    ).toBe(CHECK);
    expect(
      await outcome(admin.$client`
        insert into folder_reviewers (workspace_id, node_id, principal_id, group_id, created_by)
        values (${ws}, ${handbook}, ${editor.principalId}, ${randomUUID()}, ${me})`),
    ).toBe(CHECK);
    expect(await outcome(reviewer('handbook'))).toBe(UNIQUE);

    expect(
      await outcome(admin.$client`
        insert into activity_daily (workspace_id, day, kind, actor_id, via, count, last_at)
        values (${ws}, '2026-11-18', 'login', ${me}, 'rest', 1, now())`),
    ).toBe(CHECK);
    expect(
      await outcome(admin.$client`
        insert into activity_daily (workspace_id, day, kind, actor_id, via, count, last_at)
        values (${ws}, '2026-11-18', 'file_read', ${me}, 'web', 1, now())`),
    ).toBe(CHECK);
    // Its resource_id is null: nulls are not distinct.
    expect(await outcome(activity(ws, me))).toBe(UNIQUE);
  });

  it('a member reads the rows of the nodes they can read, and of no other', async () => {
    expect(await seen(viewer, 'node_meta')).toEqual(['handbook/pto.md', 'old', 'old/a.md']);
    expect(await seen(viewer, 'file_blobs')).toEqual(['handbook/pto.md', 'old/a.md']);
    expect(await seen(viewer, 'folder_reviewers')).toEqual(['handbook', 'old']);

    expect(await seen(editor, 'node_meta')).toEqual([
      'handbook/pto.md',
      'locked/note.md',
      'old',
      'old/a.md',
    ]);
    expect(await seen(editor, 'file_blobs')).toEqual(['handbook/pto.md', 'old/a.md']);
    expect(await seen(editor, 'folder_reviewers')).toEqual(['handbook', 'old']);

    expect(await seen(a, 'node_meta')).toEqual([
      'handbook/pto.md',
      'locked/note.md',
      'old',
      'old/a.md',
      'secret/plan.md',
    ]);
    expect(await seen(a, 'file_blobs')).toEqual(['handbook/pto.md', 'old/a.md', 'secret/plan.md']);
    expect(await seen(a, 'folder_reviewers')).toEqual(['handbook', 'old', 'secret']);

    for (const table of NODE_TABLES) expect(await seen(b, table), table).toEqual([]);
  });

  it('the rows of a deleted node show to nobody through the API role', async () => {
    await admin.$client`
      update nodes set deleted_at = now() where id in (${at('old')}, ${at('old/a.md')})`;
    for (const caller of [a, editor, viewer]) {
      for (const table of NODE_TABLES) {
        const paths = await seen(caller, table);
        expect(paths, `${caller.displayName} ${table}`).not.toContain('old');
        expect(paths, `${caller.displayName} ${table}`).not.toContain('old/a.md');
      }
    }
    // The rows are still there: only a purge or a workspace delete removes them.
    expect(await metaOf('old/a.md')).toEqual([['policy']]);
  });

  it('a viewer writes nothing', async () => {
    const pto = at('handbook/pto.md');
    const ws = a.workspaceId;
    expect(await tried(viewer, insertMeta('handbook/free.md', ws, viewer))).toBe(DENIED);
    expect(
      await changed(
        viewer,
        sql`update node_meta set tags = '{x}' where node_id = ${pto} returning node_id`,
      ),
    ).toBe(0);
    expect(
      await changed(viewer, sql`delete from node_meta where node_id = ${pto} returning node_id`),
    ).toBe(0);
    expect(await tried(viewer, insertBlob('handbook/pto.md', 2, ws, viewer))).toBe(DENIED);
    expect(await tried(viewer, insertReviewer('handbook', ws, viewer, viewer))).toBe(DENIED);
    expect(await metaOf('handbook/pto.md')).toEqual([['policy']]);
  });

  it('an editor writes the meta and adds an original where they can write, and nothing else', async () => {
    const free = at('handbook/free.md');
    const handbook = at('handbook');
    const ws = a.workspaceId;
    expect(await tried(editor, insertMeta('handbook/free.md', ws, editor))).toBe('ok');
    expect(
      await changed(
        editor,
        sql`update node_meta set tags = '{y}' where node_id = ${free} returning node_id`,
      ),
    ).toBe(1);
    expect(
      await changed(editor, sql`delete from node_meta where node_id = ${free} returning node_id`),
    ).toBe(1);

    expect(await tried(editor, insertBlob('handbook/pto.md', 2, ws, editor))).toBe('ok');
    expect(await tried(editor, sql`update file_blobs set size_bytes = 1`)).toBe(DENIED);
    expect(await tried(editor, sql`delete from file_blobs`)).toBe(DENIED);

    expect(await tried(editor, insertReviewer('handbook', ws, editor, editor))).toBe(DENIED);
    expect(
      await changed(
        editor,
        sql`update folder_reviewers set created_by = ${editor.principalId}
             where node_id = ${handbook} returning id`,
      ),
    ).toBe(0);
    expect(
      await changed(
        editor,
        sql`delete from folder_reviewers where node_id = ${handbook} returning id`,
      ),
    ).toBe(0);
    const left = await admin.$client`
      select created_by from folder_reviewers where node_id = ${handbook}`;
    expect(left.map((row) => row.created_by)).toEqual([a.principalId]);
  });

  it('an editor cannot change, or move a row onto or off, a node they only read', async () => {
    const pto = at('handbook/pto.md');
    const note = at('locked/note.md');
    const empty = at('locked/empty.md');
    const free = at('handbook/free.md');
    const ws = a.workspaceId;
    expect(
      await changed(
        editor,
        sql`update node_meta set tags = '{x}' where node_id = ${note} returning node_id`,
      ),
    ).toBe(0);
    // Onto a node they only read: the new row fails the with check.
    expect(
      await tried(editor, sql`update node_meta set node_id = ${empty} where node_id = ${pto}`),
    ).toBe(DENIED);
    // Off a node they only read: the old row is not theirs to update.
    expect(
      await changed(
        editor,
        sql`update node_meta set node_id = ${free} where node_id = ${note} returning node_id`,
      ),
    ).toBe(0);
    expect(await tried(editor, insertMeta('locked/empty.md', ws, editor))).toBe(DENIED);
    expect(await tried(editor, insertBlob('locked/empty.md', 1, ws, editor))).toBe(DENIED);

    expect(await metaOf('handbook/pto.md')).toEqual([['policy']]);
    expect(await metaOf('locked/note.md')).toEqual([['policy']]);
    expect(await metaOf('locked/empty.md')).toEqual([]);
    expect(await metaOf('handbook/free.md')).toEqual([]);
  });

  it('a manager adds, changes and removes a folder reviewer', async () => {
    const handbook = at('handbook');
    expect(await tried(a, insertReviewer('handbook', a.workspaceId, editor, editor))).toBe('ok');
    expect(
      await changed(
        a,
        sql`update folder_reviewers set created_by = ${a.principalId}
             where node_id = ${handbook} and principal_id = ${editor.principalId} returning id`,
      ),
    ).toBe(1);
    expect(
      await changed(
        a,
        sql`delete from folder_reviewers
             where node_id = ${handbook} and principal_id = ${editor.principalId} returning id`,
      ),
    ).toBe(1);
  });

  it('a caller of another workspace reads and writes nothing here', async () => {
    for (const workspaceId of [b.workspaceId, a.workspaceId]) {
      expect(await tried(b, insertMeta('handbook/free.md', workspaceId, b)), 'node_meta').toBe(
        DENIED,
      );
      expect(await tried(b, insertBlob('handbook/free.md', 1, workspaceId, b)), 'file_blobs').toBe(
        DENIED,
      );
      expect(
        await tried(b, insertReviewer('handbook', workspaceId, b, b)),
        'folder_reviewers',
      ).toBe(DENIED);
    }
    for (const table of NODE_TABLES) expect(await seen(b, table), table).toEqual([]);
    // Nor does a statement of theirs change a row here.
    expect(
      await changed(b, sql`update node_meta set tags = '{x}' returning node_id`),
      'node_meta',
    ).toBe(0);
    expect(await changed(b, sql`delete from folder_reviewers returning id`)).toBe(0);
  });

  it("a member reads its workspace's activity and writes none; the cursor is the worker's", async () => {
    const mine = (caller: Caller) =>
      as(caller, (tx) =>
        tx.execute<{ workspace_id: string }>(sql`select workspace_id from activity_daily`),
      );
    expect((await mine(viewer)).map((row) => row.workspace_id)).toEqual([a.workspaceId]);
    expect((await mine(b)).map((row) => row.workspace_id)).toEqual([b.workspaceId]);
    expect(
      await tried(
        a,
        sql`insert into activity_daily (workspace_id, day, kind, actor_id, via, count, last_at)
            values (${a.workspaceId}, '2026-11-16', 'search', ${a.principalId}, 'rest', 1, now())`,
      ),
    ).toBe(DENIED);
    expect(await tried(a, sql`update activity_daily set count = 9`)).toBe(DENIED);
    expect(await tried(a, sql`delete from activity_daily`)).toBe(DENIED);
    expect(await tried(a, sql`select 1 from activity_cursor`)).toBe(DENIED);
  });

  it('the worker reads all five in its workspace, counts activity, and deletes an original', async () => {
    for (const table of NEW_TABLES) {
      const [row] = await asWorker((tx) =>
        tx.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`),
      );
      expect(row?.n, table).toBeGreaterThan(0);
      if (table === 'activity_daily') expect(row?.n).toBe(1); // not b's
    }
    const count = sql`
      insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
      values (${a.workspaceId}, '2026-11-17', 'search', ${a.principalId}, 'unknown', null, 2, now())
      on conflict (workspace_id, day, kind, actor_id, via, resource_id)
      do update set count = activity_daily.count + excluded.count, last_at = excluded.last_at`;
    expect(await workerTried(count)).toBe('ok');
    expect(await workerTried(count)).toBe('ok');
    const counted = await admin.$client`
      select count from activity_daily where workspace_id = ${a.workspaceId} and day = '2026-11-17'`;
    expect(counted.map((row) => row.count)).toEqual([4]);

    const moved = await asWorker((tx) =>
      tx.execute(
        sql`update activity_cursor set last_seq = 9 where workspace_id = ${a.workspaceId} returning last_seq`,
      ),
    );
    expect(moved).toHaveLength(1);
    const removed = await asWorker((tx) =>
      tx.execute(sql`delete from file_blobs where node_id = ${at('secret/plan.md')} returning id`),
    );
    expect(removed).toHaveLength(1);
  });

  it('the worker writes no original, no meta and no reviewer', async () => {
    expect(await workerTried(insertBlob('handbook/free.md', 1, a.workspaceId, a))).toBe(DENIED);
    expect(await workerTried(sql`update node_meta set tags = '{x}'`)).toBe(DENIED);
    expect(await workerTried(insertReviewer('handbook', a.workspaceId, editor, a))).toBe(DENIED);
    // Nor in another workspace: its policy is the workspace wall.
    const inB = await withWorkspaceWorker(worker, b.workspaceId, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from node_meta`),
    );
    expect(inB[0]?.n).toBe(0);
  });

  it('the loop role holds nothing on four of the tables (node_meta: 110-stier-tables.sql)', async () => {
    const loop = database.connect('loop');
    for (const table of NEW_TABLES.filter((name) => name !== 'node_meta')) {
      expect(
        await outcome(
          loop.transaction(async (tx) => {
            await tx.execute(sql`select set_config('app.workspace_id', ${a.workspaceId}, true)`);
            await tx.execute(sql`select 1 from ${sql.identifier(table)}`);
          }),
        ),
        table,
      ).toBe(DENIED);
    }
  });

  it('purge_deleted still removes a deleted folder that has rows in the three tables', async () => {
    await admin.$client`
      update nodes set deleted_at = now() - interval '31 days'
       where id in (${at('old')}, ${at('old/a.md')})`;
    const [purged] = await asWorker((tx) =>
      tx.execute<{ purged_nodes: number }>(
        sql`select * from purge_deleted(${a.workspaceId}::uuid, now(), 100)`,
      ),
    );
    expect(purged?.purged_nodes).toBe(2);
    for (const table of NODE_TABLES) {
      const [left] = await admin.$client`
        select count(*)::int as n from ${admin.$client(table)}
         where node_id in (${at('old')}, ${at('old/a.md')})`;
      expect(left?.n, table).toBe(0);
    }
    // A SQL function wrote this event: it has no channel.
    const events = await admin.$client`
      select via from audit_events where workspace_id = ${a.workspaceId} and action = 'node.purge'`;
    expect(events.map((row) => row.via)).toEqual([null]);
  });

  it('delete_workspace still removes a workspace that has rows in all five tables', async () => {
    const c = await seed(admin, 'c');
    const [folder] = await admin.$client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${c.workspaceId}, 'folder', 'notes', 'notes', ${c.principalId}, 'open') returning id`;
    const nodeId = folder?.id as string;
    await admin.$client`
      insert into node_meta (node_id, workspace_id, updated_by)
      values (${nodeId}, ${c.workspaceId}, ${c.principalId})`;
    await admin.$client`
      insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
      values (${c.workspaceId}, ${nodeId}, 1, ${PDF}, 9, 'hash', 'key', ${c.principalId})`;
    await admin.$client`
      insert into folder_reviewers (workspace_id, node_id, principal_id, created_by)
      values (${c.workspaceId}, ${nodeId}, ${c.principalId}, ${c.principalId})`;
    await activity(c.workspaceId, c.principalId);
    await admin.$client`insert into activity_cursor (workspace_id) values (${c.workspaceId})`;
    const count = async (table: string) => {
      const [row] = await admin.$client`
        select count(*)::int as n from ${admin.$client(table)} where workspace_id = ${c.workspaceId}`;
      return row?.n as number;
    };
    for (const table of NEW_TABLES) expect(await count(table), table).toBe(1);

    await withPrincipal(app, c, (tx) =>
      tx.execute(sql`select delete_workspace(${c.workspaceId}::uuid)`),
    );
    for (const table of NEW_TABLES) expect(await count(table), table).toBe(0);
  });
});
