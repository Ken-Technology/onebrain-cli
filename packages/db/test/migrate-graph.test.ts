// DEV-32571: migrate drops the graph of every vector (46-vector-index.sql) once the lists that search
// walks in its place are there and valid, and keeps or builds it everywhere else. What search, the looks
// for the nearest memories and a save do without it is in packages/domain/test/search
// (nearest-at-size.test.ts, double-walks-lists.test.ts).
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '@onebrain/core';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Db, runMigrations } from '../src/index.ts';
import { LOCK_SCHEDULE, SEARCH_INDEX_LOCK } from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { STAND_IN } from './support/stand-in.ts';

const GRAPH = 'chunk_embeddings_embedding_hnsw_idx';
const LISTS = 'chunk_embeddings_embedding_lists_idx';
const sqlSource = fileURLToPath(new URL('../sql', import.meta.url));
// CI's job "Postgres without a superuser" says so; every other run has a superuser.
const noSuperuser = process.env.ONEBRAIN_EXPECT_NO_SUPERUSER === '1';
/** What a deploy that meets a holder may take here, in place of a minute. */
const SHORT = { ...LOCK_SCHEDULE, dropMs: 1_000 };

let database: TestDatabase;
let admin: Db;
const folders: string[] = [];
const holders: postgres.Sql[] = [];

beforeEach(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(holders.splice(0).map((holder) => holder.end({ timeout: 0 })));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  await database?.drop();
});

/** Every index of the public schema: its definition, whether it is valid, and the file it is in. */
async function indexes(): Promise<Record<string, { def: string; valid: boolean; file: string }>> {
  const rows = await admin.$client`
    select c.relname as name, pg_get_indexdef(i.indexrelid) as def, i.indisvalid as valid,
           pg_relation_filenode(c.oid)::text as file
      from pg_index i join pg_class c on c.oid = i.indexrelid
     where c.relnamespace = 'public'::regnamespace`;
  return Object.fromEntries(rows.map(({ name, def, valid, file }) => [name, { def, valid, file }]));
}
const without = <T>(all: Record<string, T>, name: string) =>
  Object.fromEntries(Object.entries(all).filter(([key]) => key !== name));

const LISTS_BUILD = `create index concurrently ${LISTS} on chunk_embeddings
  using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 5)`;
/** The lists, as onebrain-search-index leaves them. */
const buildLists = () => admin.$client.unsafe(LISTS_BUILD);
const MEMORY_LISTS = 'chunk_embeddings_memory_lists_idx';
const FILE_LISTS = 'chunk_embeddings_file_lists_idx';
/** Those of the memories and of the files, which stand in for LISTS once that one is taken away. */
const buildPart = (name: string) =>
  admin.$client.unsafe(`create index concurrently ${name} on chunk_embeddings
    using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_cosine_ops) with (lists = 5)
    where file_chunk is ${name === FILE_LISTS ? '' : 'not '}true`);

/** A copy of sql/ that differs from the last run's, so its files run. */
function changedSql(change: (folder: string) => void = () => {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'ob-sql-'));
  folders.push(folder);
  cpSync(sqlSource, folder, { recursive: true });
  writeFileSync(join(folder, '999-test.sql'), `select 1;\n-- ${Math.random()}\n`);
  change(folder);
  return folder;
}

/** A transaction that ran `statement` and stays open until the function it answers is called. */
async function holding(statement: string): Promise<() => Promise<void>> {
  const holder = postgres(database.url, { max: 1, onnotice: () => {} });
  holders.push(holder);
  let release = () => {};
  let held: Promise<unknown> = Promise.resolve();
  await new Promise<void>((ran, failed) => {
    held = holder
      .begin(async (sql) => {
        await sql.unsafe(statement);
        ran();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      })
      .catch(failed);
  });
  return async () => {
    release();
    await held;
  };
}

describe('without valid lists', () => {
  it('keeps the graph, and builds it where it is missing', async () => {
    const before = await indexes();
    expect(before[GRAPH]).toMatchObject({ valid: true });
    expect(before[LISTS]).toBeUndefined();
    await runMigrations(database.url);
    await runMigrations(database.url, undefined, changedSql());
    expect(await indexes()).toEqual(before);

    await admin.$client.unsafe(`drop index ${GRAPH}`);
    await runMigrations(database.url, undefined, changedSql());
    const after = await indexes();
    expect(after[GRAPH]).toMatchObject({ def: before[GRAPH]?.def, valid: true });
    expect(without(after, GRAPH)).toEqual(without(before, GRAPH));
  });

  it('keeps it beside lists that are not valid, as a build leaves them that is under way or broke', async () => {
    const before = await indexes();
    const release = await holding('lock table chunk_embeddings in row exclusive mode');
    const builder = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(builder);
    await builder.unsafe('set statement_timeout = 500');
    await expect(builder.unsafe(LISTS_BUILD)).rejects.toMatchObject({ code: '57014' });
    await release();
    expect((await indexes())[LISTS]).toMatchObject({ valid: false });

    await runMigrations(database.url);
    await runMigrations(database.url, undefined, changedSql());
    expect(without(await indexes(), LISTS)).toEqual(before);
  });
});

// DEV-35179: onebrain-search-index takes the lists of everything away once those of the two parts are there.
describe('with the lists of the memories and of the files alone', () => {
  it('drops the graph once both are there, and does not build it again; one of the two is not enough', async () => {
    await runMigrations(database.url);
    await buildPart(MEMORY_LISTS);
    const before = await indexes();
    await runMigrations(database.url, undefined, changedSql());
    expect(await indexes()).toEqual(before);

    await buildPart(FILE_LISTS);
    const both = await indexes();
    await runMigrations(database.url);
    expect(await indexes()).toEqual(without(both, GRAPH));
    await runMigrations(database.url, undefined, changedSql());
    expect(await indexes()).toEqual(without(both, GRAPH));
  });

  it('makes the graph where only one of them is there and there is none', async () => {
    await buildPart(FILE_LISTS);
    await admin.$client.unsafe(`drop index ${GRAPH}`);
    await runMigrations(database.url, undefined, changedSql());
    expect((await indexes())[GRAPH]).toMatchObject({ valid: true });
  });
});

describe('with valid lists', () => {
  it('drops the graph and nothing else, at the first migrate after they are there, and never builds it again', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const dropped = () =>
      said.mock.calls.filter(([line]) => line.startsWith('Dropped the old vector index')).length;
    await runMigrations(database.url);
    expect(dropped()).toBe(0);
    await buildLists();
    const before = await indexes();
    expect(before[GRAPH]).toMatchObject({ valid: true });

    // No file of sql/ changed since the last run: the lists alone did.
    await runMigrations(database.url);
    const after = await indexes();
    expect(after[GRAPH]).toBeUndefined();
    expect(after).toEqual(without(before, GRAPH));
    for (const kept of [
      LISTS,
      'chunk_embeddings_file_hnsw_idx',
      'forgotten_memories_embedding_hnsw_idx',
    ]) {
      expect(after[kept], kept).toMatchObject({ valid: true });
    }
    expect(dropped()).toBe(1);

    await runMigrations(database.url);
    await runMigrations(database.url, undefined, changedSql());
    expect(await indexes()).toEqual(after);
    expect(dropped()).toBe(1);
  });

  it('holds up no read, no write and no deploy while a transaction that read the table is open, and drops it at the next', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await buildLists();
    const release = await holding('select count(*) from chunk_embeddings');
    const deploy = runMigrations(database.url, { ...LOCK_SCHEDULE, dropMs: 4_000 });
    // It waits for that transaction, with the graph no longer valid.
    await vi.waitFor(async () => expect((await indexes())[GRAPH]?.valid).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });
    const other = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(other);
    await other.begin(async (sql) => {
      await sql`set local lock_timeout = 1`;
      await sql`select count(*) from chunk_embeddings`;
      await sql`update chunk_embeddings set node_id = node_id`;
      await sql`delete from chunk_embeddings`;
    });
    expect((await indexes())[GRAPH]).toMatchObject({ valid: false });
    await deploy;
    expect(warned).toHaveBeenCalledWith(
      'The old vector index could not be dropped now; the next deploy tries again',
      { index: GRAPH, code: '57014', withinMs: 4_000 },
    );
    expect((await indexes())[GRAPH]).toMatchObject({ valid: false });

    await release();
    // Also when the files run, which refuse an invalid index of a name they would build.
    await runMigrations(database.url, undefined, changedSql());
    expect((await indexes())[GRAPH]).toBeUndefined();
  });

  it('leaves the graph as it was while the lists are being renewed, and does not cancel that build', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await buildLists();
    const before = await indexes();
    // As a build holds them, and a vacuum the second.
    const release = await holding(`select pg_advisory_xact_lock(${SEARCH_INDEX_LOCK});
      lock table chunk_embeddings in share update exclusive mode`);
    await runMigrations(database.url, SHORT);
    expect(warned).toHaveBeenCalledTimes(1);
    expect(await indexes()).toEqual(before);
    await release(); // its transaction is still there to end: nothing cancelled it
    await runMigrations(database.url);
    expect(await indexes()).toEqual(without(before, GRAPH));
  });
});

describe('an image from before this change, on a database without the graph', () => {
  /** Its sql/: the graph is stated whatever else is there. */
  const olderSql = () =>
    changedSql((folder) => {
      const file = join(folder, '46-vector-index.sql');
      const now = readFileSync(file, 'utf8').replace(/^--.*\n/gm, '');
      const older = now.replace(/\$ddl\$\)\s+where not exists[\s\S]*$/, '$$ddl$$);\n');
      expect(now).toContain(LISTS);
      expect(older).not.toContain(LISTS);
      writeFileSync(file, older);
    });

  it('stops before it changes anything where there are over 100,000 vectors, and goes on with the empty index that stands in', async ({
    skip,
  }) => {
    skip(noSuperuser, 'only a superuser may write pg_class');
    await buildLists();
    await runMigrations(database.url);
    const before = await indexes();
    expect(before[GRAPH]).toBeUndefined();
    // ANALYZE's estimate, set by hand.
    await admin.$client`update pg_class set reltuples = 2500000 where oid = 'chunk_embeddings'::regclass`;
    const older = olderSql();
    await expect(runMigrations(database.url, undefined, older)).rejects.toThrow(
      /^chunk_embeddings has about 2,500,000 rows, so chunk_embeddings_embedding_hnsw_idx must be built by hand before this deploy, outside a transaction: create index concurrently if not exists /,
    );
    expect(await indexes()).toEqual(before);

    await admin.$client.unsafe(STAND_IN);
    expect((await indexes())[GRAPH]).toMatchObject({ valid: true });
    await runMigrations(database.url, undefined, older);
    // This runner's own last step, as at the next deploy of a newer image: the stand-in goes too.
    expect(await indexes()).toEqual(before);
  });

  // As a version from before DEV-35179 does too, which looks for the lists of everything alone: it is why the
  // way back builds those first (deploy/cloud/README.md, "The search index").
  it('stops there too beside the lists of the parts, which it does not look for', async ({
    skip,
  }) => {
    skip(noSuperuser, 'only a superuser may write pg_class');
    await runMigrations(database.url);
    await buildPart(MEMORY_LISTS);
    await buildPart(FILE_LISTS);
    await runMigrations(database.url);
    await admin.$client`update pg_class set reltuples = 2500000 where oid = 'chunk_embeddings'::regclass`;
    await expect(runMigrations(database.url, undefined, olderSql())).rejects.toThrow(
      /must be built by hand before this deploy/,
    );
  });

  it('builds the graph itself where there are fewer', async () => {
    await buildLists();
    const before = await indexes();
    await runMigrations(database.url);
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    await runMigrations(database.url, undefined, olderSql());
    // Built by the older file, and dropped again by this runner's last step.
    expect(said.mock.calls.map(([line]) => line)).toContainEqual(
      expect.stringMatching(/^Dropped the old vector index/),
    );
    expect(await indexes()).toEqual(without(before, GRAPH));
  });
});
