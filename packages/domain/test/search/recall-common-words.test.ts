// DEV-32630: what recall reads for a word thousands of memories hold. chunks_matching reads and
// ranks every match, so a stem that more chunks the caller may read hold than recall looks up is not
// looked up (stems_over, packages/db/sql/443-recall-stems-over.sql). A memory near in meaning still
// counts for the common words it holds, and a small workspace beside a big one keeps every word of
// its own.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { eachTransaction, type Sent } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { RECALL_BARS } from '../../src/salience/recall.ts';
import {
  filters,
  fullTextShared,
  stemsHeld,
  WORDS_READ,
  wordsRead,
} from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup, stemIndexes } from './fixture.ts';

const MODEL = 'qwen3-embedding-0.6b-int8';
const BAR = RECALL_BARS[MODEL] as { similarity: number; bar: number };
const CROWD = 6_000; // more than recall looks up (WORDS_READ)
const VECTORS = 600; // of the crowd, so the workspace holds more vectors than WALK
const WALK = 500; // hnsw.max_scan_tuples here: a workspace of no more than that is small

let fx: Fixture;

/** `count` accepted memories in clients/acme, one chunk each: `text` and the memory's number. */
async function crowd(text: string, count: number) {
  await fx.admin.execute(sql`
    with folder as (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/acme'),
    m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select ${fx.kenso}, folder.id, decode('00', 'hex'), 'accepted', ${fx.a}, ${`${text} `} || i, 1
        from folder, generate_series(1, ${count}) i
      returning id, folder_node_id, dedupe_key)
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select ${fx.kenso}, 'memory', m.id, m.folder_node_id, 0, decode('00', 'hex'),
           to_tsvector('english', m.dedupe_key)
      from m`);
}

/**
 * Row `n` of a crowd's vector, at cosine similarity `similarity` to basis(0) like every other's, and beside
 * that nearly at right angles to them: `axis` + n, and a little of every other axis. Each has its own, as
 * real memories do: the graph can walk around a crowd of one and the same vector for ever and miss the few
 * beside it, and since DEV-33138 a walk always goes through the index. At right angles to the last digit all
 * of them are equally far from each other, and of equal ones pgvector links any: the graph falls apart, and
 * a walk missed the near memory in a third of the databases, with no code of ours in them (DEV-33588).
 */
const ownVector = (n: SQL, similarity: number, axis: number) => sql`(
  select array_agg(case d when 1 then ${similarity}::float8
                     else x * ${Math.sqrt(1 - similarity ** 2)}::float8 / length end order by d)
    from (select d, x, sqrt(sum(x * x) over ()) as length
            from (select d, case d when 1 then 0 when ${axis}::int + ${n}::int + 1 then 1
                              else 0.02 * (hashint4(d + 1024 * ${n}::int) % 1000) / 1000 end::float8 as x
                    from generate_series(1, 1024) d) own) scaled)::real[]::halfvec(1024)`;

/** A memory in `folder` whose chunk's vector is at cosine similarity `similarity` to basis(0). */
async function memory(
  text: string,
  similarity: number,
  axis: number,
  [workspaceId, folder] = [fx.kenso, 'clients/acme'],
) {
  const vector = basis(axis).map((v) => v * Math.sqrt(1 - similarity ** 2));
  vector[0] = similarity;
  const [id, chunk] = [randomUUID(), randomUUID()];
  await fx.admin.transaction(async (tx) => {
    const sealed = async (column: string, row: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, workspaceId, column, row, text));
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select ${id}, workspace_id, id, ${await sealed('memories.text_enc', id)}, 'accepted', ${fx.a}, ${id}, 1
        from nodes where workspace_id = ${workspaceId} and path = ${folder}`);
    await tx.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, 0,
             ${await sealed('chunks.text_enc', chunk)}, to_tsvector('english', ${text})
        from memories where id = ${id}`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
        from chunks where id = ${chunk}`);
  });
  return id;
}

/** The API's database with the walk cut to WALK, so 600 vectors are a big workspace. */
const cut = (db: Db, seen: Sent[] = []): Db =>
  eachTransaction(db, {
    start: (ask) => ask(`select set_config('hnsw.max_scan_tuples', '${WALK}', true)`),
    seen: (sent) => seen.push(sent),
  });

/** What one statement took: entries from the index of words, and rows of chunks. */
type Took = { text: string; matched: number; read: number };

/**
 * The words half of recall, how many entries it took from the index of words (every match of a stem
 * it looked up, inside chunks_matching) and how many rows of chunks it read in all, and the same for
 * each statement it ran: the lookup is the one that calls chunks_matching, the count stems_over.
 * What stems_held says of its stems is asked after that, and in none of these.
 */
const words = (caller: Caller, query: string) =>
  withPrincipal(cut(fx.ctx.db), caller, async (tx) => {
    const counters = async () => {
      const [row] = await tx.execute<{ matched: number; read: number }>(sql`
        select pg_stat_get_xact_tuples_returned('chunks_search_idx'::regclass)::int as matched,
               (pg_stat_get_xact_tuples_fetched('chunks'::regclass)
                + pg_stat_get_xact_tuples_returned('chunks'::regclass))::int as read`);
      return row as { matched: number; read: number };
    };
    const statements: Took[] = [];
    const dialect = new PgDialect();
    const counted = new Proxy(tx, {
      get: (inner, name) =>
        name === 'execute'
          ? async (query: SQL) => {
              const before = await counters();
              const result = await inner.execute(query);
              const after = await counters();
              statements.push({
                text: dialect.sqlToQuery(query).sql,
                matched: after.matched - before.matched,
                read: after.read - before.read,
              });
              return result;
            }
          : Reflect.get(inner, name, inner),
    });
    const found = await fullTextShared(counted, query, filters(['memory'], null, null));
    const sum = (key: 'matched' | 'read') => statements.reduce((n, one) => n + one[key], 0);
    const of = (name: string) => statements.filter((one) => one.text.includes(name));
    const took = {
      matched: sum('matched'),
      read: sum('read'),
      lookup: of('chunks_matching('),
      count: of('stems_over('),
    };
    return { ...found, ...took, held: await found.held(found.stems) };
  });

const recall = async (query: string, caller = fx.asA, embedded = true, seen: Sent[] = []) => {
  const ctx = {
    ...fx.ctx,
    db: cut(fx.ctx.db, seen),
    embed: async () => (embedded ? { embedding: basis(0), modelId: MODEL } : null),
  };
  return (await search(ctx, caller, { query, mode: 'recall' })).data.map((hit) => hit.id);
};

const m: Record<string, string> = {};
beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('notes/x.md', 'start', { caller: fx.asAInOther });
  await crowd('campaign', CROWD);
  await crowd('budget planning', 2_400);
  await crowd('budget', 200);
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${ownVector(sql`n`, 0, 20)}
      from (select workspace_id, id, node_id, row_number() over () as n
              from chunks where workspace_id = ${fx.kenso} and owner_kind = 'memory' limit ${VECTORS}) c`);
  m.rare = await memory('The quokka mural is about the campaign', 0, 10);
  // Too far for its meaning alone, close enough with the word it shares.
  m.near = await memory('One campaign a quarter', (BAR.similarity + BAR.bar) / 2, 11);
  m.other = await memory('The campaign has a quokka', 0, 12, [fx.other, 'notes']);
  await stemIndexes(fx.admin);
  // As autovacuum does: the statistics stems_common reads, and the GIN index's list of new rows
  // emptied, which a lookup would else read whole.
  await fx.admin.execute(sql`vacuum analyze chunks, chunk_embeddings`);
});
afterAll(() => fx?.close());

describe('a word thousands of memories hold', () => {
  it('is not looked up: recall reads the matches of the rarer words alone', async () => {
    const { shared, stems, common, complete, lookup, count } = await words(
      fx.asA,
      'campaign quokka mural',
    );
    expect([...stems].sort()).toEqual(['campaign', 'mural', 'quokka']);
    expect(common).toEqual(['campaign']);
    expect(complete).toBe(true);
    // The one match, with every word of the prompt it holds, the common one too.
    expect([...shared.values()].map((held) => [...held].sort())).toEqual([
      ['campaign', 'mural', 'quokka'],
    ]);
    // It and the small workspace's: the index of words holds every workspace's chunks.
    expect(lookup.map((one) => one.matched)).toEqual([2]);
    // What a@test may read decides it: a sixteenth of the chunks says that it holds "campaign" more
    // than 2,000 times (about 375 of its 6,000), so the count reads neither those nor 2,001, and the
    // rarer stems' few.
    expect(count).toHaveLength(1);
    expect(count[0]?.read).toBeGreaterThan(WORDS_READ / 16);
    expect(count[0]?.read).toBeLessThan(WORDS_READ / 8);
  });

  it('counts a stem few chunks hold through the index, not every chunk of the workspace', async () => {
    const { count } = await words(fx.asA, 'quokka mural');
    // m.rare's and the small workspace's m.other: three rows in all, of the workspace's 9,000.
    expect(count).toHaveLength(1);
    expect(count[0]?.read).toBeLessThan(10);
  });

  it('looks nothing up for a prompt of common words alone, and counts no further than it needs', async () => {
    const { shared, common, read, lookup } = await words(fx.asA, 'the campaign');
    expect(shared.size).toBe(0);
    expect(common).toEqual(['campaign']);
    expect(lookup).toEqual([]);
    expect(read).toBeLessThanOrEqual(WORDS_READ + 1);
  });

  it('still counts for a memory near in meaning', async () => {
    expect(await recall('the campaign')).toEqual([m.near]);
    // The same memory with no word shared stays under the bar.
    expect(await recall('zebra crossing')).toEqual([]);
  });

  it('leaves the other words as they are, a quote in one too', async () => {
    // Postgres keeps an address as one word: acme.test/plan?for='x'.
    const address = "acme.test/plan?for='x'";
    const wanted = await memory(`The campaign prices are on https://${address}`, 0, 17);
    try {
      const { shared, common } = await words(fx.asA, `campaign https://${address}`);
      expect(common).toEqual(['campaign']);
      expect([...shared.values()].flat()).toEqual(expect.arrayContaining(['campaign', address]));
      expect(shared.size).toBe(1);
    } finally {
      await fx.admin.execute(sql`update memories set status = 'retired' where id = ${wanted}`);
    }
  });

  it('is no rare word when the embedder is down', async () => {
    expect(await recall('campaign quokka', fx.asA, false)).toEqual([]);
    expect(await recall('campaign quokka mural', fx.asA, false)).toEqual([m.rare]);
  });
});

describe('stems_common (packages/db/sql/365-recall-stem-counts.sql)', () => {
  const common = (stems: string[], rows: number) =>
    withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      const [row] = await tx.execute<{ common: string[] }>(
        sql`select stems_common(${`{${stems.join(',')}}`}::text[], ${rows}) as common`,
      );
      return row?.common;
    });

  it('keeps the rarest stems while their chunks together stay within the limit', async () => {
    const stems = ['campaign', 'budget', 'plan', 'quokka', 'unheard'];
    // plan 2,400, budget 2,600, campaign 6,000.
    expect(await common(stems, 100_000)).toEqual([]);
    expect(await common(stems, 5_500)).toEqual(['campaign']);
    expect(await common(stems, 4_000)).toEqual(['budget', 'campaign']);
    expect(await common(['campaign'], 5_500)).toEqual(['campaign']);
  });

  it('runs only for the API role', async () => {
    const fn = 'stems_common(text[], integer)';
    const [row] = await fx.admin.execute(sql`
      select has_function_privilege('onebrain_app', ${fn}, 'execute') as app,
             has_function_privilege('onebrain_worker', ${fn}, 'execute') as worker,
             has_function_privilege('onebrain_loop', ${fn}, 'execute') as loop`);
    expect(row).toEqual({ app: true, worker: false, loop: false });
  });
});

describe('a subject with hundreds of memories close enough', () => {
  it('reads about the closest 50 when they settle the answer', async () => {
    const closest = [
      await memory('The offsite is at the lake', 0.97, 13),
      await memory('The offsite is in June', 0.96, 14),
      await memory('The offsite has a budget', 0.95, 15),
    ];
    await crowd('offsite', 300);
    // Each passes the bar: far closer than it needs to be, and under the three above.
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, ${MODEL}, ${ownVector(sql`n`, 0.8, 640)}
        from (select c.workspace_id, c.id, c.node_id, row_number() over () as n
                from chunks c join memories m on m.id = c.owner_id
               where m.dedupe_key like 'offsite %') c`);
    const seen: Sent[] = [];
    expect(await recall('the offsite', fx.asA, true, seen)).toEqual(closest);
    const read = seen.filter((query) => query.sql.includes('c.text_enc'));
    // The ids are one parameter, an array.
    expect(read.map((query) => String(query.params[0]).split(',').length)).toEqual([50]);
  });

  it('measures the 50 nearest and 100 of the others that share a word, not each of them', async () => {
    const seen: Sent[] = [];
    await recall('the offsite', fx.asA, true, seen);
    const measured = seen
      .filter((query) => query.sql.includes('where e.chunk_id = any('))
      .map((query) => query.params.find((param) => String(param).startsWith('{')));
    expect(measured.map((ids) => String(ids).split(',').length)).toEqual([100]);
  });

  it('asks for the embedding beside the words half, and waits for it after', async () => {
    const seen: Sent[] = [];
    // This embedder answers only once the search has read something: one that waited first never ends.
    const embed = () =>
      new Promise<{ embedding: number[]; modelId: string }>((resolve) => {
        const poll = setInterval(() => {
          if (seen.length === 0) return;
          clearInterval(poll);
          resolve({ embedding: basis(0), modelId: MODEL });
        }, 5);
      });
    const ctx = { ...fx.ctx, db: cut(fx.ctx.db, seen), embed };
    const { data, vector } = await search(ctx, fx.asA, { query: 'the offsite', mode: 'recall' });
    expect(vector).toBe(true);
    expect(data).toHaveLength(3);
  });

  it('leaves out more of a long prompt: its stems share what a short one may read', async () => {
    // 39 stems no chunk holds beside "offsite" (stem offsit), which a@test may read in 303 chunks.
    const filler = Array.from({ length: 39 }, (_, i) => `zq${i}x`).join(' ');
    expect(wordsRead(40)).toBe(200);
    const long = await words(fx.asA, `the offsite ${filler}`);
    expect(long.common).toEqual(['offsit']);
    expect(long.held.get('offsit')).toBe(201);
    // So the count read a few more than 200, not all 303: the 201 it asks for with an eighth and 4 more,
    // and before that some 20 of the sixteenth, where 27 would have said so (stems_sampled).
    expect(long.count[0]?.read).toBeLessThan(303);
    const short = await words(fx.asA, 'the offsite');
    expect(short.common).toEqual([]);
    expect(short.held.get('offsit')).toBe(303);
  });
});

describe('a small workspace beside a big one', () => {
  it('keeps a word that is common only elsewhere, and reads its own chunks alone', async () => {
    const { shared, common, held, matched, read } = await words(fx.asAInOther, 'campaign quokka');
    expect(common).toEqual([]);
    expect([...shared.values()].map((stems) => [...stems].sort())).toEqual([
      ['campaign', 'quokka'],
    ]);
    expect(Object.fromEntries(held)).toEqual({ campaign: 1, quokka: 1 });
    expect(matched).toBe(0);
    expect(read).toBeLessThan(50);
  });

  it('finds the memory by two words rare in it when the embedder is down', async () => {
    expect(await recall('campaign quokka', fx.asAInOther, false)).toEqual([m.other]);
  });

  it('ranks, counts and leaves out as the index does', async () => {
    // More matches than recall ranks (WORDS_RANKED), fewer than it leaves out (WORDS_READ).
    await crowd('harbor', 1_000);
    const where = filters(['memory'], null, null);
    const stems = ['budget', 'campaign', 'harbor', 'quokka'];
    const query = stems.join(' ');
    const { own, index, counted } = await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      // Not cut: a workspace this size reads its own chunks.
      const read = await fullTextShared(tx, query, where);
      const own = { ...read, held: await read.held(stems) };
      const index = await tx.execute<{ id: string }>(sql`
        select id from chunks_matching('harbor | quokka'::tsquery, 500, '{memory}',
          '{}', '{}', '{}', '{}', false, null, null, '{}') as hit(id)`);
      return { own, index, counted: await stemsHeld(tx, stems, 100_000, where) };
    });
    // a@test may read 2,601 chunks that hold "budget" and 6,002 "campaign": both left out.
    expect(own.common).toEqual(['budget', 'campaign']);
    expect(own.complete).toBe(false);
    expect([...own.shared.keys()].sort()).toEqual(index.map((row) => row.id).sort());
    // Counted no further than one past what the prompt reads, as the index's way counts (DEV-33138):
    // in full, 2,601 here against the index's 2,001, a stem weighed less on this way than on that.
    expect(counted.get('budget')).toBe(2_601);
    expect(own.held).toEqual(
      new Map([...counted].map(([stem, n]) => [stem, Math.min(n, WORDS_READ + 1)])),
    );
    // Cut, the same workspace reads through the index of words, and reads the same.
    const viaIndex = await withPrincipal(cut(fx.ctx.db), fx.asA, async (tx) => {
      const read = await fullTextShared(tx, query, where);
      return { ...read, held: await read.held(stems) };
    });
    expect(viaIndex.common).toEqual(own.common);
    expect(viaIndex.complete).toBe(own.complete);
    expect(viaIndex.shared).toEqual(own.shared);
    expect(viaIndex.held).toEqual(own.held);
  });
});
