// What a recall reads must not hang on when Postgres last counted its tables. Between two runs of
// autovacuum the statistics are old, and three of recall's statements then took a plan that read every
// memory of a workspace once for each stem, chunk or folder: 7 to 21 s in place of 0.2, while recall has
// 500 ms. So these count what each one reads, in every state autovacuum can leave: no time is measured.
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { filters, fullTextShared, stemsHeld } from '../../src/search/query.ts';
import { type Fixture, setup } from './fixture.ts';

/** In kenso, which Postgres has counted, and in other, which it has not. */
const COUNTED = 5_000;
const NEW = 600;
const FOLDERS = 60;
/** Files beside those memories, and the chunks of each. */
const FILES = 20;
const CHUNKS = 40;
/** Stems of a prompt: `campaign`, which every memory holds, and others that none does. */
const STEMS = ['campaign', ...Array.from({ length: 19 }, (_, i) => `zq${i}x`)];
const MEMORIES = filters(['memory'], null, null);

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  // Counted here alone: autovacuum would do it at a time of its own.
  for (const table of ['memories', 'chunks', 'nodes']) {
    await fx.admin.execute(sql.raw(`alter table ${table} set (autovacuum_enabled = off)`));
  }
  await fx.file('clients/x.md', 'start');
  await fx.file('notes/x.md', 'start', { caller: fx.asAInOther });
});
afterAll(() => fx?.close());

/** `count` live memories that hold "campaign", one chunk each, spread over the workspace's folders. */
const crowd = (workspace: string, count: number) => sql`
  with f as (select array_agg(id) as ids from nodes where workspace_id = ${workspace} and kind = 'folder'),
  m as (
    insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
    select ${workspace}, f.ids[1 + i % cardinality(f.ids)], '\\x00', 'accepted', ${fx.a},
           'campaign ' || gen_random_uuid()
      from f, generate_series(1, ${count}) i
    returning id, folder_node_id, dedupe_key)
  insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
  select ${workspace}, 'memory', id, folder_node_id, 0, '\\x00', to_tsvector('english', dedupe_key) from m`;

/** What `run` gives as `caller`, its searches of the index of words, and the memories and chunks it read. */
const reads = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const so = async () => {
      const rows = (table: string) => sql`(pg_stat_get_xact_tuples_returned(${table}::regclass)
                + (select sum(pg_stat_get_xact_tuples_returned(indexrelid)) from pg_index
                    where indrelid = ${table}::regclass))::int`;
      const [row] = await tx.execute<{ words: number; memories: number; chunks: number }>(sql`
        select pg_stat_get_xact_numscans('chunks_search_idx'::regclass)::int as words,
               ${rows('memories')} as memories, ${rows('chunks')} as chunks`);
      return row as { words: number; memories: number; chunks: number };
    };
    const before = await so();
    const got = await run(tx);
    const after = await so();
    return {
      got,
      words: after.words - before.words,
      memories: after.memories - before.memories,
      chunks: after.chunks - before.chunks,
    };
  });

it('counts the stems of a prompt with one search of the words each, whatever Postgres has counted', async () => {
  const analyze = () => fx.admin.execute(sql`analyze memories, chunks`);
  const read = async () => {
    const { got, words } = await reads(fx.asA, (tx) => stemsHeld(tx, STEMS, 51, MEMORIES));
    return { campaign: got.get('campaign'), none: got.get('zq0x'), words };
  };
  const empty = () => fx.admin.execute(sql`delete from memories`);
  const seen: Record<string, unknown> = {};
  await fx.admin.execute(crowd(fx.kenso, NEW));
  seen.never = await read();
  await analyze();
  seen.now = await read();
  await empty();
  await fx.admin.execute(sql`delete from chunks where owner_kind = 'memory'`);
  await analyze(); // the pages are still there, with nothing in them
  await fx.admin.execute(crowd(fx.kenso, NEW));
  seen['when all were deleted'] = await read();
  await empty();
  await fx.admin.execute(sql`delete from chunks where owner_kind = 'memory'`);
  await fx.admin.execute(sql`vacuum memories, chunks`);
  await fx.admin.transaction(async (tx) => {
    await tx.execute(crowd(fx.kenso, NEW));
    await analyze(); // on another connection: it sees the pages, and none of the rows
  });
  seen['while they were written'] = await read();
  const one = { campaign: 51, none: 0, words: STEMS.length };
  expect(seen).toEqual({
    never: one,
    now: one,
    'when all were deleted': one,
    'while they were written': one,
  });
});

it('reads each memory of a workspace once, also one filled since Postgres counted the table', async () => {
  await fx.admin.execute(crowd(fx.kenso, COUNTED));
  for (let i = 0; i < FOLDERS; i++) {
    await fx.file(`notes${i}/x.md`, 'start', { caller: fx.asAInOther });
  }
  // Nothing of other's is counted, as of a workspace made since: not the chunks of its files either.
  await fx.admin.execute(sql`delete from chunks where workspace_id = ${fx.other}`);
  await fx.admin.execute(sql`vacuum analyze memories, chunks, nodes`);
  await fx.admin.execute(crowd(fx.other, NEW));
  const words = () =>
    reads(fx.asAInOther, async (tx) => {
      const { held, shared, common } = await fullTextShared(tx, 'campaign launch', MEMORIES);
      const counts = await held(['campaign']);
      return { campaign: counts.get('campaign'), shared: shared.size, common };
    });
  // What a time phrase keeps, and what its places alone, files too (401-search-kept.sql).
  const kept = (from: string | null) =>
    reads(fx.asAInOther, async (tx) => {
      const [row] = await tx.execute<{ kept: number }>(sql`
        select cardinality(chunks_kept(20000, 40000, '{file,memory}', '{}', '{}', false,
                                       now() - ${from}::interval, null, '{}')) as kept`);
      return row?.kept;
    });
  const all = async () => ({
    words: await words(),
    kept: await kept('1 day'),
    in: await kept(null),
  });
  const uncounted = await all();
  await fx.admin.execute(sql`analyze memories, chunks`);
  const counted = await all();
  for (const state of [uncounted, counted]) {
    expect(state.words.got).toEqual({ campaign: NEW, shared: 500, common: [] });
    expect(state.words.words).toBe(0); // its own chunks, not the index of words
    expect(state.words.memories).toBeLessThanOrEqual(2 * NEW);
    expect(state.kept.got).toBe(NEW);
    expect(state.kept.memories).toBeLessThanOrEqual(3 * NEW);
    expect(state.kept.chunks).toBeLessThanOrEqual(3 * NEW);
    expect(state.in.got).toBe(NEW);
    expect(state.in.chunks).toBeLessThanOrEqual(3 * NEW);
  }
});

// DEV-33138: with thousands of memories in each folder, Postgres took a file for as full. For each file it
// then went through the index entries of every file chunk in the table: 4.4 s for a search of files only.
it('reads the chunks of each file once, however many files there are beside full folders', async () => {
  for (let i = 0; i < FILES; i++) await fx.file(`clients/f${i}.md`, 'start');
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select c.workspace_id, 'file_version', c.owner_id, c.node_id, i, '\\x00', ''
      from chunks c, generate_series(1, ${CHUNKS - 1}) i
     where c.workspace_id = ${fx.kenso} and c.owner_kind = 'file_version'`);
  await fx.admin.execute(crowd(fx.kenso, COUNTED));
  await fx.admin.execute(sql`analyze memories, chunks, nodes`);
  const { got, chunks } = await reads(fx.asA, async (tx) => {
    const [row] = await tx.execute<{ kept: number }>(sql`
      select cardinality(chunks_kept(5000, 40000, '{file}', '{}', '{}', false, null, null, '{}')) as kept`);
    return row?.kept;
  });
  const all = (FILES + 1) * CHUNKS; // clients/x.md too
  expect(got).toBe(all);
  expect(chunks).toBeLessThanOrEqual(2 * all);
});
