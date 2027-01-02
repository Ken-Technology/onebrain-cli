// DEV-32630: what recall shows a reader depends only on what that reader may read, in its own
// workspace. Whether recall looks a stem up is decided by how many chunks the caller may read hold
// it (stems_over, packages/db/sql/443-recall-stems-over.sql), never by the table's statistics: so
// another person's private memories, another workspace's words and when ANALYZE last ran move no
// answer. Both ways of reading the words (the index, or a small workspace's own chunks) answer the
// same, so whichever an estimate picks, the answer stays.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { eachTransaction } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import {
  filters,
  fullTextShared,
  stemsHeld,
  WORDS_READ,
  wordsRead,
} from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const MODEL = 'qwen3-embedding-0.6b-int8';
/** hnsw.max_scan_tuples here: a workspace of more vectors reads its words through the index. */
const CUT = 500;
/** The default: under it the same workspace is small, and reads its own chunks. */
const UNCUT = 20_000;
/** Each nearer than the memories the tests look for, and never shown on its own (bar 0.58). */
const DECOYS = 120;

type World = { fx: Fixture; b: Caller; workspace: string; folder: string; axis: number };

/** The API's database with the walk set to `walk` in each transaction. */
const cut = (db: Db, walk: number): Db =>
  eachTransaction(db, {
    start: (ask) => ask(`select set_config('hnsw.max_scan_tuples', '${walk}', true)`),
  });

/**
 * Two workspaces, and b@test a member of kenso beside a@test. `workspace` gets what makes it big
 * once the walk is cut: 600 far vectors and DECOYS memories nearer the prompt than any the tests
 * look for, none of them shown. Autovacuum is off on the two tables recall's estimates read, so the
 * statistics change only where a test says ANALYZE.
 *
 * The decoys go in first, on a circle, each beside the next: so every graph has a way to all of them.
 * After the far vectors, which are all alike and fill each other's links, the graph linked none to a new
 * decoy until one of them came to its upper level, one in 16 by chance. In about 1 graph of 100 the walk
 * so met 21 of the 120 and went on to the memory behind them, which a@test was then shown.
 */
async function world(inOther: boolean): Promise<World> {
  const fx = await setup();
  for (const table of ['chunks', 'chunk_embeddings']) {
    await fx.admin.execute(sql.raw(`alter table ${table} set (autovacuum_enabled = off)`));
  }
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('notes/x.md', 'start', { caller: fx.asAInOther });
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const b = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${b}, 'editor')`);
  const w: World = {
    fx,
    b: { ...fx.asA, principalId: b, actsAs: b, displayName: 'b@test', email: 'b@test' },
    workspace: inOther ? fx.other : fx.kenso,
    folder: inOther ? 'notes' : 'clients/acme',
    axis: 10,
  };
  await fx.admin.execute(sql`
    with folder as (select id from nodes where workspace_id = ${w.workspace} and path = ${w.folder}),
    m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select ${w.workspace}, folder.id, decode('00', 'hex'), 'accepted', ${fx.a}, 'decoy ' || i, 1
        from folder, generate_series(1, ${DECOYS}) i
      returning id, folder_node_id, dedupe_key),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${w.workspace}, 'memory', m.id, m.folder_node_id, 0, decode('00', 'hex'),
             to_tsvector('english', m.dedupe_key)
        from m
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select c.workspace_id, c.id, c.node_id, ${MODEL},
           ('[' || array_to_string(array(
              select case j when 0 then 0.56
                            when 100 then sqrt(1 - 0.56 ^ 2) * cos(2 * pi() * k / ${sql.raw(String(DECOYS))})
                            when 101 then sqrt(1 - 0.56 ^ 2) * sin(2 * pi() * k / ${sql.raw(String(DECOYS))})
                            else 0 end
                from generate_series(0, 1023) j), ',') || ']')::halfvec(1024)
      from (select c.*, row_number() over (order by c.id) as k from c) c`);
  await crowd(w, 'filler', 600, { far: true });
  return w;
}

/**
 * `count` accepted memories, one chunk each: `text` and the memory's number. In `w.folder`, or
 * private to a@test (`mine`); in kenso when `kenso`. `far` gives each a vector at similarity 0.
 * Their text is no ciphertext: none of them is ever shown.
 */
async function crowd(
  w: World,
  text: string,
  count: number,
  opts: { mine?: boolean; kenso?: boolean; far?: boolean } = {},
) {
  const workspace = opts.kenso ? w.fx.kenso : w.workspace;
  const path = opts.kenso ? 'clients/acme' : w.folder;
  const [folder, owner] = opts.mine
    ? [sql`null::uuid`, sql`${w.fx.a}::uuid`]
    : [
        sql`(select id from nodes where workspace_id = ${workspace} and path = ${path})`,
        sql`null::uuid`,
      ];
  const chunks = await w.fx.admin.execute<{ id: string }>(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key, source_tier)
      select ${workspace}, ${folder}, ${owner}, decode('00', 'hex'), 'accepted', ${w.fx.a},
             ${`${text} `} || i, 1
        from generate_series(1, ${count}) i
      returning id, folder_node_id, owner_principal_id, dedupe_key)
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                        text_enc, search)
    select ${workspace}, 'memory', m.id, m.folder_node_id, m.owner_principal_id, 0,
           decode('00', 'hex'), to_tsvector('english', m.dedupe_key)
      from m
    returning id`);
  if (opts.far) {
    await w.fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, ${MODEL},
             ${`[${basis(900).join(',')}]`}::halfvec(1024)
        from chunks where id = any(${`{${chunks.map((c) => c.id).join(',')}}`}::uuid[])`);
  }
}

/**
 * A memory whose chunk's vector is at cosine similarity `similarity` to the prompt's (basis(0)), on
 * an axis of its own: in `w.folder`, or private to a@test (`mine`).
 */
async function memory(w: World, text: string, similarity: number, mine = false) {
  const { fx, workspace } = w;
  const vector = basis(w.axis++).map((v) => v * Math.sqrt(1 - similarity ** 2));
  vector[0] = similarity;
  const [id, chunk] = [randomUUID(), randomUUID()];
  await fx.admin.transaction(async (tx) => {
    const sealed = async (column: string, row: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, workspace, column, row, text));
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key, source_tier)
      values (${id}, ${workspace},
              ${mine ? null : sql`(select id from nodes where workspace_id = ${workspace} and path = ${w.folder})`},
              ${mine ? fx.a : null}, ${await sealed('memories.text_enc', id)}, 'accepted', ${fx.a}, ${id}, 1)`);
    await tx.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, owner_principal_id, 0,
             ${await sealed('chunks.text_enc', chunk)}, to_tsvector('english', ${text})
        from memories where id = ${id}`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
        from chunks where id = ${chunk}`);
  });
  return id;
}

/** As autovacuum would: the statistics stems_common and workspace_vectors_estimate read. */
const analyze = (w: World) => w.fx.admin.execute(sql`vacuum analyze chunks, chunk_embeddings`);

type Prompt = [query: string, embedded: boolean];

/** What `caller` is shown for each prompt: ids, scores and tentative flags, in order. */
async function answers(w: World, caller: Caller, prompts: Prompt[], walk = CUT) {
  const shown: Record<string, { id: string; score: number; tentative: boolean }[]> = {};
  for (const [query, embedded] of prompts) {
    const ctx = {
      ...w.fx.ctx,
      db: cut(w.fx.ctx.db, walk),
      embed: async () => (embedded ? { embedding: basis(0), modelId: MODEL } : null),
    };
    const { data } = await search(ctx, caller, { query, mode: 'recall' });
    shown[`${query}, embedding ${embedded ? 'up' : 'down'}`] = data.map((hit) => ({
      id: hit.id,
      score: hit.score,
      tentative: hit.tentative === true,
    }));
  }
  return shown;
}

/**
 * How the words half read `query` for `caller`: the stems it did not look up, and whether it
 * counted them through the index of words (stems_over) or read the workspace's own chunks.
 */
const route = (w: World, caller: Caller, query: string, walk = CUT) =>
  withPrincipal(cut(w.fx.ctx.db, walk), caller, async (tx) => {
    const run: string[] = [];
    const dialect = new PgDialect();
    const seen = new Proxy(tx, {
      get: (inner, name) =>
        name === 'execute'
          ? (query: SQL) => {
              run.push(dialect.sqlToQuery(query).sql);
              return inner.execute(query);
            }
          : Reflect.get(inner, name, inner),
    });
    const { common } = await fullTextShared(seen, query, filters(['memory'], null, null));
    return { common, path: run.some((text) => text.includes('stems_over(')) ? 'index' : 'own' };
  });

const ids = (shown: Record<string, { id: string }[]>) =>
  Object.fromEntries(Object.entries(shown).map(([key, hits]) => [key, hits.map((hit) => hit.id)]));

describe("another person's 2,500 private memories with a word", () => {
  let w: World;
  const m: Record<string, string> = {};
  const prompts: Prompt[] = [
    ['wombat ledger', true],
    ['wombat ledger', false],
  ];
  beforeAll(async () => {
    w = await world(false);
    // Each found by the one word it shares, behind the decoys: only the words half finds them.
    m.wombat = await memory(w, 'The wombat sleeps all day', 0.54);
    m.ledger = await memory(w, 'The ledger closes on Friday', 0.54);
    // Far in meaning: shown only when the embedding fails, by its two rare words.
    m.both = await memory(w, 'A wombat chewed the ledger', 0);
  });
  afterAll(() => w?.fx.close());

  it('moves nothing b is shown, before and after ANALYZE, on either path', async () => {
    const before = await answers(w, w.b, prompts);
    expect(ids(before)).toEqual({
      'wombat ledger, embedding up': expect.arrayContaining([m.wombat, m.ledger]),
      'wombat ledger, embedding down': [m.both],
    });
    expect(before['wombat ledger, embedding up']).toHaveLength(2);
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);

    await crowd(w, 'ledger', 2_500, { mine: true });
    expect(await answers(w, w.b, prompts)).toEqual(before);
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    // The statistics now list "ledger": a@test may read 2,501 chunks that hold it, b two.
    expect(await route(w, w.fx.asA, 'wombat ledger')).toEqual({
      common: ['ledger'],
      path: 'index',
    });
    expect(await route(w, w.b, 'wombat ledger')).toEqual({ common: [], path: 'index' });
    // The workspace is small under the default walk: it reads its own chunks, and answers the same.
    expect(await route(w, w.b, 'wombat ledger', UNCUT)).toEqual({ common: [], path: 'own' });
    expect(await answers(w, w.b, prompts, UNCUT)).toEqual(before);
  });
});

describe('one private memory at the threshold', () => {
  let w: World;
  const m: Record<string, string> = {};
  const prompts: Prompt[] = [['the tarn', true]];
  beforeAll(async () => {
    w = await world(false);
    // b may read 2,000 chunks that hold "tarn": no more than recall looks up (WORDS_READ).
    await crowd(w, 'tarn', 1_999);
    // Ranked above the crowd by the word's three places, so among the best 500 the index gives.
    m.tarn = await memory(w, 'Tarn, tarn, tarn: the lake above the hut', 0.54);
  });
  afterAll(() => w?.fx.close());

  it('moves nothing b is shown when a@test saves it and forgets it, before and after ANALYZE', async () => {
    const before = await answers(w, w.b, prompts);
    expect(ids(before)).toEqual({ 'the tarn, embedding up': [m.tarn] });
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);

    const mine = await memory(w, 'My tarn', 0, true);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    // a@test may read 2,001 now, b still 2,000: only a@test's recall leaves the word out.
    expect(await route(w, w.fx.asA, 'the tarn')).toEqual({ common: ['tarn'], path: 'index' });
    expect(await route(w, w.b, 'the tarn')).toEqual({ common: [], path: 'index' });
    expect(await answers(w, w.b, prompts, UNCUT)).toEqual(before);

    await w.fx.admin.execute(sql`update memories set status = 'retired' where id = ${mine}`);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    expect(await route(w, w.fx.asA, 'the tarn')).toEqual({ common: [], path: 'index' });
  });

  it('leaves the word out on both paths for a reader who may read more than that', async () => {
    await memory(w, 'My other tarn', 0, true);
    // a@test's prompt has no other word: what it finds is what is near, on either path.
    expect(await route(w, w.fx.asA, 'the tarn')).toEqual({ common: ['tarn'], path: 'index' });
    expect(await route(w, w.fx.asA, 'the tarn', UNCUT)).toEqual({ common: ['tarn'], path: 'own' });
    const [onIndex, onOwn] = [
      await answers(w, w.fx.asA, prompts),
      await answers(w, w.fx.asA, prompts, UNCUT),
    ];
    expect(onOwn).toEqual(onIndex);
    expect(ids(onIndex)).toEqual({ 'the tarn, embedding up': [] });
  });
});

// DEV-33138: stems_held counted the memories an access rule hides from the reader, and the ones that
// wait for their decision with somebody else. One of them with the word took it past what recall looks
// up, and a reader who may write could so ask a hidden memory for a word.
describe('a memory an access rule hides, at the threshold', () => {
  let w: World;
  const m: Record<string, string> = {};
  let rule: string;
  // A pasted paragraph: with 162 stems recall looks up none that 51 chunks hold (wordsRead).
  const PASTED = `quokka ledger ${Array.from({ length: 160 }, (_, i) => `zed${i}`).join(' ')}`;
  const prompts: Prompt[] = [
    ['the tarn', true],
    [PASTED, true],
    [PASTED, false],
  ];
  /** A live memory in the shared folder that holds the word, with exactly these access keys. */
  const hidden = async (keys: string[]) => {
    const id = await memory(w, 'The tarn froze over, said the quokka', 0);
    await w.fx.admin.execute(
      sql`update memories set access_keys = ${`{${keys.join(',')}}`}::uuid[] where id = ${id}`,
    );
    return id;
  };
  beforeAll(async () => {
    w = await world(false);
    // b may read 2,000 chunks that hold "tarn": no more than recall looks up (WORDS_READ).
    await crowd(w, 'tarn', 1_999);
    m.tarn = await memory(w, 'Tarn, tarn, tarn: the lake above the hut', 0.54);
    // And 50 that hold "quokka": no more than a rare word has (RARE_MATCHES).
    await crowd(w, 'quokka', 49);
    // Far in meaning: shown only when the embedding fails, by its two rare words.
    m.both = await memory(w, 'A quokka chewed the ledger', 0);
    // A rule that admits a@test and not b.
    const [row] = await w.fx.admin.execute<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${w.fx.kenso}, '\\x00', ${w.fx.a}, 'active', ${`{${w.fx.a}}`}::uuid[])
      returning id`);
    rule = row?.id as string;
  });
  afterAll(() => w?.fx.close());

  it('moves nothing b is shown, embedding up and down, before and after ANALYZE, on either path', async () => {
    const before = await answers(w, w.b, prompts);
    expect(wordsRead(162)).toBe(50);
    expect(ids(before)).toMatchObject({
      'the tarn, embedding up': [m.tarn],
      [`${PASTED}, embedding down`]: [m.both],
    });
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);

    // One the rule hides, one that waits for its decision with a@test, one that waits with nobody.
    const ruled = await hidden([rule]);
    await hidden([w.fx.a]);
    await hidden(['00000000-0000-0000-0000-000000000000']);
    const [chunk] = await w.fx.admin.execute<{ keys: string[] }>(
      sql`select access_keys as keys from chunks where owner_id = ${ruled}`,
    );
    expect(chunk?.keys).toEqual([rule]);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    await analyze(w);
    expect(await answers(w, w.b, prompts)).toEqual(before);
    // a@test holds the rule's key and their own: 2,002 now, and their recall leaves the word out.
    expect(await route(w, w.fx.asA, 'the tarn')).toEqual({ common: ['tarn'], path: 'index' });
    expect(await route(w, w.b, 'the tarn')).toEqual({ common: [], path: 'index' });
    // And 52 with "quokka", more than their pasted paragraph looks up: the embedding down shows
    // them nothing, where b still gets the one memory with both words.
    expect(ids(await answers(w, w.fx.asA, [[PASTED, false]]))).toEqual({
      [`${PASTED}, embedding down`]: [],
    });
    // The workspace is small under the default walk: it reads its own chunks, and answers the same.
    expect(await route(w, w.b, 'the tarn', UNCUT)).toEqual({ common: [], path: 'own' });
    expect(await answers(w, w.b, prompts, UNCUT)).toEqual(before);
  });
});

describe('another workspace full of the word', () => {
  let w: World;
  const m: Record<string, string> = {};
  const prompts: Prompt[] = [
    ['campaign launch', true],
    ['campaign launch', false],
    ['campaign quokka', true],
    ['campaign quokka', false],
  ];
  beforeAll(async () => {
    // The reader's workspace is other: big once the walk is cut, small under the default.
    w = await world(true);
    m.far = await memory(w, 'The campaign launch is in May', 0.54);
    m.rare = await memory(w, 'The quokka mural is about the campaign', 0);
  });
  afterAll(() => w?.fx.close());

  it('moves nothing its reader is shown, embedding up and down, before and after ANALYZE', async () => {
    const reader = w.fx.asAInOther;
    const before = await answers(w, reader, prompts);
    expect(ids(before)).toEqual({
      'campaign launch, embedding up': [m.far],
      'campaign launch, embedding down': [m.far],
      'campaign quokka, embedding up': [m.far],
      'campaign quokka, embedding down': [m.rare],
    });
    await analyze(w);
    expect(await answers(w, reader, prompts)).toEqual(before);

    await crowd(w, 'campaign', 6_000, { kenso: true });
    await crowd(w, 'launch', 3_000, { kenso: true });
    expect(await answers(w, reader, prompts)).toEqual(before);
    await analyze(w);
    expect(await answers(w, reader, prompts)).toEqual(before);
    // Common in the table and in kenso, a small workspace here (no vectors), where a@test leaves
    // both out reading its own chunks; in other two memories hold them.
    expect(await route(w, w.fx.asA, 'campaign launch')).toEqual({
      common: ['campaign', 'launch'],
      path: 'own',
    });
    expect(await route(w, reader, 'campaign launch')).toEqual({ common: [], path: 'index' });
    expect(await route(w, reader, 'campaign launch', UNCUT)).toEqual({ common: [], path: 'own' });
    expect(await answers(w, reader, prompts, UNCUT)).toEqual(before);
  });
});

// DEV-33138: a pasted paragraph looks up no stem the reader holds in more than 50 chunks, and
// stems_held counts no further than 51. A small workspace that reads its own chunks counted on: 62.
// Recall weighs a stem by that number, and which way a workspace reads turns on the whole table's
// statistics: so 2,500 chunks with the word in another workspace, and an ANALYZE, moved the score of
// a memory at the bar, and it was no longer shown.
describe('a word the reader holds in a few more memories than a long prompt looks up', () => {
  let w: World;
  let shown = '';
  // 170 stems that no memory holds, and the three of the memory.
  const paragraph = `quokka mural campaign ${Array.from({ length: 170 }, (_, i) => `zq${i}x`).join(' ')}`;
  const prompts: Prompt[] = [
    [paragraph, true],
    [paragraph, false],
  ];
  /** How the words half read the paragraph: its way, and how many chunks it says hold the word. */
  const read = (caller: Caller) =>
    withPrincipal(cut(w.fx.ctx.db, UNCUT), caller, async (tx) => {
      const run: string[] = [];
      const dialect = new PgDialect();
      const seen = new Proxy(tx, {
        get: (inner, name) =>
          name === 'execute'
            ? (query: SQL) => {
                run.push(dialect.sqlToQuery(query).sql);
                return inner.execute(query);
              }
            : Reflect.get(inner, name, inner),
      });
      const { common, held } = await fullTextShared(
        seen,
        paragraph,
        filters(['memory'], null, null),
      );
      return {
        path: run.some((text) => text.includes('stems_over(')) ? 'index' : 'own',
        common,
        ...Object.fromEntries(await held(['quokka', 'mural'])),
      };
    });
  beforeAll(async () => {
    w = await world(true);
    shown = await memory(w, 'The quokka mural is about the campaign', 0.62);
    await crowd(w, 'quokka', 61); // 62 with the memory
  });
  afterAll(() => w?.fx.close());

  it('has the same number on both ways, so another workspace’s words move no score', async () => {
    const reader = w.fx.asAInOther;
    expect(wordsRead(173)).toBe(50);
    const way = { common: ['quokka'], quokka: 51, mural: 1 };
    expect(await read(reader)).toEqual({ path: 'index', ...way });
    const before = await answers(w, reader, prompts, UNCUT);
    expect(ids(before)[`${paragraph}, embedding up`]).toEqual([shown]);

    await crowd(w, 'quokka', 2_500, { kenso: true });
    await analyze(w);
    // Common in the table now, and the reader's workspace is a small one: it reads its own chunks.
    expect(await read(reader)).toEqual({ path: 'own', ...way });
    expect(await answers(w, reader, prompts, UNCUT)).toEqual(before);
  });
});

describe('a stem tens of thousands of memories hold', () => {
  let w: World;
  const HELD = 24_000;
  /** What a prompt of 80 stems counts to, one past wordsRead(80). */
  const LONG = wordsRead(80) + 1;
  beforeAll(async () => {
    w = await world(true);
    await crowd(w, 'harbor', HELD, { kenso: true });
    await crowd(w, 'harbor', 3);
  });
  afterAll(() => w?.fx.close());

  /** stems_held as `caller`, to `limit`, and the entries each index of words gave. */
  const held = (caller: Caller, limit: number, ...stems: string[]) =>
    withPrincipal(w.fx.ctx.db, caller, async (tx) => {
      const entries = async () => {
        const [row] = await tx.execute<{ whole: number; sample: number }>(sql`
          select pg_stat_get_xact_tuples_returned('chunks_search_idx'::regclass)::int as whole,
                 coalesce(pg_stat_get_xact_tuples_returned(to_regclass('chunks_search_sample_idx')), 0)::int
                   as sample`);
        return row as { whole: number; sample: number };
      };
      const start = await entries();
      const asked = stems.length ? stems : ['harbor'];
      const counts = await stemsHeld(tx, asked, limit, filters(['memory'], null, null));
      const end = await entries();
      return {
        held: Object.fromEntries(counts),
        whole: end.whole - start.whole,
        sample: end.sample - start.sample,
      };
    });

  const all = async () => ({
    kenso: await held(w.fx.asA, WORDS_READ + 1),
    other: await held(w.fx.asAInOther, WORDS_READ + 1),
    kensoLong: await held(w.fx.asA, LONG),
    otherLong: await held(w.fx.asAInOther, LONG),
  });
  const SAMPLE = sql`create index chunks_search_sample_idx on chunks using gin (search)
    where id < '10000000-0000-0000-0000-000000000000'`;

  // No migration makes the sample's index: the server builds it (deploy/selfhost/onebrain-search-index).
  it('is counted in full, to the same number, until the index of the sample is there and valid', async () => {
    const numbers = async () => Object.values(await all()).map((one) => one.held);
    const none = await all();
    expect(Object.values(none).map(({ sample }) => sample)).toEqual([0, 0, 0, 0]);
    expect(none.kenso.whole).toBeGreaterThanOrEqual(HELD);
    await w.fx.admin.execute(SAMPLE);
    const valid = (is: boolean) =>
      w.fx.admin.execute(sql`update pg_index set indisvalid = ${is}
        where indexrelid = 'chunks_search_sample_idx'::regclass`);
    // As a build that was cut off leaves it.
    await valid(false);
    expect(await all()).toEqual(none);
    await valid(true);
    expect(await numbers()).toEqual(Object.values(none).map((one) => one.held));
    expect((await all()).kenso).toMatchObject({ whole: 0 });
  });

  it('is counted in a sixteenth of the chunks, in full when that is not enough, and the number stays', async () => {
    const before = await all();
    expect(before.kenso.held).toEqual({ harbor: WORDS_READ + 1 });
    expect(before.other.held).toEqual({ harbor: 3 });
    expect(before.kensoLong.held).toEqual({ harbor: LONG });
    expect(before.otherLong.held).toEqual({ harbor: 3 });
    await analyze(w);
    // The statistics change neither the number nor how it is counted.
    const after = await all();
    expect(after).toEqual(before);
    for (const { whole, sample } of [after.kenso, after.kensoLong]) {
      expect(whole).toBe(0);
      expect(sample).toBeGreaterThan(0);
      expect(sample).toBeLessThan(HELD / 8);
    }
    // In other the sample says too little: every match is read.
    expect(after.other.whole).toBeGreaterThanOrEqual(HELD);
    expect(after.otherLong.whole).toBeGreaterThanOrEqual(HELD);
  });

  // Of a prompt of more than four stems (DEV-35179): each list was read to its end, so a prompt of 40
  // common words took twice as long as one of five.
  it('is told from a part of the sixteenth in a longer prompt, where the reader’s own suffice', async () => {
    const prompt = ['harbor', 'nowhere', 'neither', 'nobody', 'nothing'];
    const alone = { kenso: await held(w.fx.asA, LONG), other: await held(w.fx.asAInOther, LONG) };
    const long = {
      kenso: await held(w.fx.asA, LONG, ...prompt),
      other: await held(w.fx.asAInOther, LONG, ...prompt),
    };
    expect(long.kenso.held).toMatchObject(alone.kenso.held);
    expect(long.kenso.whole).toBe(0);
    expect(long.kenso.sample).toBeGreaterThan(0);
    expect(long.kenso.sample).toBeLessThan(alone.kenso.sample / 3);
    // Of another workspace's 24,000 the part settles nothing: it is counted as before, to the same 3.
    expect(long.other.held).toMatchObject({ harbor: 3 });
    expect(long.other.whole).toBe(alone.other.whole);
  });

  it('is counted there too for a reader who may read few of those that hold it', async () => {
    await crowd(w, 'lagoon', 21_000, { kenso: true, mine: true });
    await crowd(w, 'lagoon view', 4_000, { kenso: true });
    const { whole, sample, ...rest } = await held(w.b, WORDS_READ + 1, 'lagoon');
    expect(rest.held).toEqual({ lagoon: WORDS_READ + 1 });
    expect(whole).toBe(0);
    expect(sample).toBeLessThan(25_000 / 8);
  });
});
