// The deploy that sorts the caller's readable set and has the policies look a row up in it by halves
// (sql/102-readable-once.sql, DEV-35179), and the rollback of it, while a request is open. A request
// that asks for its set while the deploy holds nodes waits inside the function of before, which ends
// with the set of before once the deploy is through. The policies its next statements meet are the new
// ones, and in a set that is not sorted they miss rows the caller may read. The seven tables that look a
// row up in it since DEV-37796 are here too, and the deploy from the policies they had.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type postgres from 'postgres';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runMigrations, type Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const NODES = 50;
/** The tables whose policy looks its rows up in the sorted set, by the column it looks up. A use of a
 * node is only written as the caller: `used` below. */
const TABLES = {
  nodes: 'id',
  memories: 'folder_node_id',
  chunks: 'node_id',
  chunk_embeddings: 'node_id',
  memory_counts: 'folder_node_id',
  source_items: 'folder_node_id',
  file_versions: 'node_id',
  node_meta: 'node_id',
  item_usage: 'item_id',
  file_blobs: 'node_id',
  memory_targets: 'node_id',
  improvements: 'node_id',
};
const ALL = Object.fromEntries([...Object.keys(TABLES), 'usage_events'].map((t) => [t, NODES]));
/** The lock the last file of a held deploy waits for, with every table it changes locked. */
const GATE = 35_179;

let database: TestDatabase;
let admin: Sql;
let app: Sql;
let ws: string;
let viewer: string;
let nodes: string[]; // their ids
const folders: string[] = [];

/**
 * sql/ as it is, as it was while seven tables hashed the set (DEV-37796), or as it was before the set
 * was sorted, with `last` run after everything it makes.
 */
type Which = 'now' | 'hashed' | 'before';
function files(which: Which, last: string): string {
  const folder = mkdtempSync(join(tmpdir(), 'ob-readable-'));
  folders.push(folder);
  cpSync(fileURLToPath(new URL('../sql', import.meta.url)), folder, { recursive: true });
  const older = { now: [], hashed: ['hashed'], before: ['hashed', 'before'] }[which];
  for (const name of older) {
    const text = readFileSync(join(import.meta.dirname, 'support', `readable-${name}.sql`), 'utf8');
    writeFileSync(join(folder, `998-${name}.sql`), text);
  }
  writeFileSync(join(folder, '999-last.sql'), `${last}\n-- ${which}`);
  return folder;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waited 20 seconds for a lock wait');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
/** Whether somebody waits in this database for a lock on nodes, or for the gate. */
const waited = async (what: 'nodes' | 'gate') =>
  (
    await admin`
      select 1 from pg_locks
       where not granted and database = (select oid from pg_database where datname = current_database())
         and case when ${what} = 'nodes' then relation = 'nodes'::regclass
                  else locktype = 'advisory' and objid = ${GATE} end`
  ).length > 0;

/** How many nodes' rows the caller reads in this table. */
async function rowsOf(sql: postgres.TransactionSql, table: string, column: string) {
  const [row] = await sql.unsafe(`select count(distinct ${column})::int as n from ${table}`);
  return row?.n as number;
}
/** How many nodes the caller may write a use of: all in one statement, so every one or none. */
const used = (sql: postgres.TransactionSql): Promise<number> =>
  sql
    .savepoint(
      (inner) => inner`
        insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
        select ${ws}, 'file', id, ${viewer}, 'read' from unnest(${nodes}::uuid[]) id`,
    )
    .then(
      (written) => written.count,
      (error: { code?: string }) => {
        if (error.code !== '42501') throw error;
        return 0;
      },
    );
/** Both for every table, a statement each. */
async function shown(sql: postgres.TransactionSql): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [table, column] of Object.entries(TABLES)) {
    counts[table] = await rowsOf(sql, table, column);
  }
  return { ...counts, usage_events: await used(sql) };
}
const asViewer = (sql: postgres.TransactionSql, perRequest: boolean) =>
  sql`select set_config('app.workspace_id', ${ws}, true),
             set_config('app.principal_id', ${viewer}, true),
             set_config('app.acts_as', ${viewer}, true),
             set_config('app.readable_per_request', ${perRequest ? 'on' : ''}, true)`;

/** What a request reads that asks for its set while the deploy of `to` has every table locked. */
async function askedDuring(to: Which, perRequest: boolean) {
  const gate = await admin.reserve();
  let deploy: Promise<void> = Promise.resolve();
  try {
    await gate`select pg_advisory_lock(${GATE})`;
    deploy = runMigrations(
      database.url,
      { timeoutMs: 10_000, attempts: 3, retryWaitMs: 50, maxRetryWaitMs: 50 },
      files(
        to,
        `select onebrain_deploy.apply_definitions(); select pg_advisory_xact_lock(${GATE});`,
      ),
    );
    deploy.catch(() => {}); // awaited below
    await until(() => waited('gate'));
    // A snapshot's set is kept past the deploy where the snapshot is the transaction's.
    const reads = app.begin(perRequest ? '' : 'isolation level repeatable read', async (sql) => {
      await asViewer(sql, perRequest);
      const [asked] = await sql`select cardinality(readable_node_ids()) as n`;
      return { asked: asked?.n, ...(await shown(sql)) };
    });
    reads.catch(() => {}); // awaited below
    await until(() => waited('nodes'));
    await gate`select pg_advisory_unlock(${GATE})`;
    await deploy;
    return await reads;
  } finally {
    await gate`select pg_advisory_unlock_all()`;
    gate.release();
    await deploy;
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await admin`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await admin`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`;
  ws = workspace?.id;
  const [person] = await admin`
    insert into principals (kind, email, display_name) values ('user', 'v@test', 'v') returning id`;
  viewer = person?.id;
  await admin`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${viewer}, 'viewer')`;
  // The ids fall as the rows go, so the set of before comes out as far from sorted as it can.
  await admin`
    insert into nodes (id, workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access)
    select (lpad(to_hex(1000 - i), 8, '0') || '-0000-4000-8000-000000000000')::uuid, ${ws}, 'folder',
           'f' || i, 'f' || i, '{}', ${viewer}, 'workspace', 'open'
      from generate_series(1, ${NODES}) i`;
  nodes = (await admin`select id from nodes`).map((row) => row.id);
  await admin`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      select workspace_id, id, '\\x00', 'accepted', ${viewer}, path from nodes
      returning id, folder_node_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${ws}, 'memory', id, folder_node_id, 0, '\\x00', '' from m
      returning id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id)
    select ${ws}, id, node_id, 'fake' from c`;
  await admin`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
    select workspace_id, 'agent_save', id, '\\x00', path from nodes`;
  await admin`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind,
                               author_principal_id, via, size_bytes)
    select workspace_id, id, 1, '\\x00', 'h', 'create', ${viewer}, 'rest', 1 from nodes`;
  await admin`
    insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
    select workspace_id, id, 1, 'application/pdf', 1, 'h', path, ${viewer} from nodes`;
  await admin`
    insert into node_meta (node_id, workspace_id, updated_by) select id, workspace_id, ${viewer} from nodes`;
  await admin`
    insert into item_usage (workspace_id, item_kind, item_id) select workspace_id, 'file', id from nodes`;
  await admin`
    insert into memory_targets (workspace_id, memory_id, node_id, score)
    select workspace_id, id, folder_node_id, 1 from memories`;
  await admin`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
    select workspace_id, id, 1, '\\x00', '\\x00', '\\x00', ${viewer} from nodes`;
  // Else autovacuum does it beside a deploy, waits for what that granted on the table, and keeps the
  // table from it until the deploy starts over.
  await admin.unsafe(`analyze ${Object.keys(TABLES).join(', ')}`);
}, 120_000);
afterAll(async () => {
  await database?.drop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

it.each([
  { set: 'for its request', perRequest: true },
  { set: 'for its snapshot', perRequest: false },
])(
  'a request that asks for its set during the deploy, or its rollback, reads every row after it: kept $set',
  async ({ perRequest }) => {
    await runMigrations(database.url, undefined, files('before', 'select 1;'));
    const forth = await askedDuring('now', perRequest);
    const back = await askedDuring('before', perRequest);
    expect({ forth, back }).toEqual({
      forth: { asked: NODES, ...ALL },
      back: { asked: NODES, ...ALL },
    });
  },
  120_000,
);

/** A deploy of `to`, and which policies and triggers it made. */
async function deployed(to: Which, last: string): Promise<string[]> {
  const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    // It gives way to a request before a request would to it (deadlock_timeout, a second).
    const lock = { timeoutMs: 500, attempts: 60, retryWaitMs: 50, maxRetryWaitMs: 200 };
    await runMigrations(database.url, lock, files(to, last));
    const line = logged.mock.calls.map(String).find((text) => text.includes('Ran the sql/ files'));
    return (JSON.parse(line ?? '{}').made as string[]).sort();
  } finally {
    logged.mockRestore();
  }
}

it('requests beside a deploy over the policies that hashed the set, and its rollback, read and write every row', async () => {
  const seven = [
    'policy file_blobs_app on file_blobs',
    'policy file_versions_app on file_versions',
    'policy improvements_app on improvements',
    'policy item_usage_app on item_usage',
    'policy memory_targets_app on memory_targets',
    'policy node_meta_app on node_meta',
    'policy usage_events_app_insert on usage_events',
  ];
  await runMigrations(database.url, undefined, files('hashed', 'select 1;'));
  let over = false;
  let asked = 0;
  const wrong: unknown[] = [];
  // Each asks for its set and then reads one table, or writes the uses: the deploy may come between the
  // two. One table each, so that no request holds one while it waits for another the deploy has.
  const tables = [...Object.entries(TABLES), ['usage_events', ''] as const];
  const requests = Array.from({ length: 3 }, async (_, reader) => {
    for (let i = reader; !over; i++) {
      const [table, column] = tables[i % tables.length] as [string, string];
      try {
        const rows = await app.begin(async (sql) => {
          await asViewer(sql, i % 2 === 0);
          await sql`select readable_node_ids()`;
          return table === 'usage_events' ? await used(sql) : await rowsOf(sql, table, column);
        });
        if (rows !== NODES) wrong.push([table, rows]);
      } catch (error) {
        wrong.push([table, error]);
      }
      asked++;
      await new Promise((resolve) => setTimeout(resolve, 5)); // or the deploy never gets a table
    }
  });
  try {
    expect(await deployed('now', 'select 1;')).toEqual(seven);
    expect(await deployed('hashed', 'select 2;')).toEqual(seven);
    expect(await deployed('now', 'select 3;')).toEqual(seven);
    // The files again, with nothing changed in them but a comment: nothing is made.
    expect(await deployed('now', 'select 4;')).toEqual([]);
  } finally {
    over = true;
    await Promise.all(requests);
  }
  expect(wrong).toEqual([]);
  expect(asked).toBeGreaterThan(tables.length);
}, 120_000);
