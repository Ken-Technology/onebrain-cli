// DEV-33138: over 20,000 vectors the vector half walks the HNSW index, which is approximate. On the
// recall eval's crowd of real text the walk at pgvector's ef_search of 40 brought back the nearest
// memory in about half of the searches (README, "The nearest memory at size"). This crowd has the
// same trap, made without a model: around each of ten queries, 300 memories close to each other and
// nearer than the rest, the one nearest memory alone on the far side of the query, and 21,700 more
// that lie every way from it at every distance. A walk that keeps 40 rows fills with the 300 and
// stops there; reading more of them changes nothing. The walk search makes now keeps enough rows to
// step past them.
import { runMigrations, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FILE_LISTS_INDEX,
  filters,
  LISTS_INDEX,
  LISTS_WALK,
  MEMORY_LISTS_INDEX,
  nearestScored,
  reading,
  type SearchExtra,
  WALK_BEFORE,
  WALK_SETTINGS,
  walkIndex,
  walkQuery,
} from '../../src/search/query.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const TRAPS = 10;
const DECOYS = 300;
const CROWD = 21_700;

let fx: Fixture;
const nearestOf: string[] = [];

/**
 * A vector as SQL over a row of `crowd_rows`: `wq` on the query's axis `q`, `wd` on the axis `d`
 * beside it, and dense noise about `noise` long on every axis from 30 up, from a hash of `seed`.
 * Dense, so no two distances tie: the index links tied rows as it never would real ones.
 */
const VECTOR = sql.raw(`(select array_agg(
    case j - 1 when r.q then r.wq when r.d then r.wd else 0 end
    + case when j > 30
      then r.noise * (((hashint8(r.seed * 1031 + j) & 2147483647) % 20001) / 10000.0 - 1) * 0.0549
      else 0 end
    order by j) from generate_series(1, 1024) j)::halfvec(1024)`);

beforeAll(async () => {
  fx = await setup();
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'crowd', 'crowd', '{}'::uuid[], ${fx.a}, 'workspace', 'open', 'inherit')`);
  await fx.admin.transaction(async (tx) => {
    // Query k is basis(3k). The crowd lies toward one query each, at similarity 0 to 0.68; the
    // decoys at 0.69, the far side of axis 3k + 2; the nearest at 0.75, its near side.
    await tx.execute(sql`
      create temp table crowd_rows on commit drop as
      select 'crowd-' || i as key, (i % ${TRAPS}) * 3 as q, -1 as d, a as wq, 0.0 as wd,
             i::bigint as seed, sqrt(1 - a * a) as noise
        from (select i, 0.68 * ((hashint4(i * 7 + 1) & 2147483647) % 1000) / 1000.0 as a
                from generate_series(1, ${CROWD}) i) x
      union all
      select 'decoy-' || k || '-' || i, k * 3, k * 3 + 2, 0.70, -0.70, 1000000 * (k + 1) + i, 0.1
        from generate_series(0, ${TRAPS - 1}) k, generate_series(1, ${DECOYS}) i
      union all
      select 'nearest-' || k, k * 3, k * 3 + 2, 0.76, 0.64, 3000000 * (k + 1), 0.1
        from generate_series(0, ${TRAPS - 1}) k`);
    await tx.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
      select ${fx.kenso}, n.id, '\\x00'::bytea, 'accepted', now(), ${fx.a}, r.key
        from crowd_rows r, nodes n where n.workspace_id = ${fx.kenso} and n.path = 'crowd'`);
    await tx.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
        from memories m join crowd_rows r on r.key = m.dedupe_key
       where m.workspace_id = ${fx.kenso}`);
    // Built once over all of them, as 46-vector-index.sql builds it: quicker than row by row.
    await tx.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select c.workspace_id, c.id, c.node_id, null, 'fake', ${VECTOR}
        from chunks c join memories m on m.id = c.owner_id join crowd_rows r on r.key = m.dedupe_key
       where c.workspace_id = ${fx.kenso}`);
    await tx.execute(sql`set local maintenance_work_mem = '256MB'`);
    await tx.execute(sql`
      create index chunk_embeddings_embedding_hnsw_idx on chunk_embeddings
        using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64)`);
  });
  await fx.admin.execute(sql`analyze memories, chunks, chunk_embeddings`);
  for (let k = 0; k < TRAPS; k++) {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      select c.id from chunks c join memories m on m.id = c.owner_id
       where m.workspace_id = ${fx.kenso} and m.dedupe_key = ${`nearest-${k}`}`);
    nearestOf.push((row as { id: string }).id);
  }
}, 300_000);
afterAll(() => fx?.close());

/**
 * As a@test, with the planner on the index, as on a live table: on one this small it may scan and
 * sort, which is exact. 'exact' turns index scans off.
 */
const run = <T>(plan: 'index' | 'exact', fn: (tx: Tx) => Promise<T>) =>
  withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    await tx.execute(
      plan === 'index'
        ? sql`select set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`
        : sql`select set_config('enable_indexscan', 'off', true)`,
    );
    return fn(tx);
  });

const query = (k: number) => basis(3 * k);
const where = () => filters(['memory'], null, null);

/** How many of the ten queries `first` gives the planted nearest memory for. */
async function foundBy(first: (k: number) => Promise<string | undefined>): Promise<number> {
  let found = 0;
  for (let k = 0; k < TRAPS; k++) if ((await first(k)) === nearestOf[k]) found += 1;
  return found;
}

describe('the nearest memory in a crowd over 20,000', () => {
  it('is the planted one, ranked exactly', async () => {
    const found = await foundBy(async (k) => {
      const rows = await run('exact', (tx) =>
        tx.execute<{ id: string }>(walkQuery(query(k), 'fake', where())),
      );
      return rows[0]?.id;
    });
    expect(found).toBe(TRAPS);
  });

  it('is missed by the walk before DEV-33138: ef_search 40, the nearest 50 it reads', async () => {
    const found = await foundBy(async (k) => {
      const rows = await run('index', (tx) =>
        walkIndex<{ id: string }>(
          tx,
          walkQuery(query(k), 'fake', where(), WALK_BEFORE.read),
          WALK_BEFORE.efSearch,
        ),
      );
      return rows[0]?.id;
    });
    expect(found).toBeLessThan(TRAPS);
  });

  it('is found by the vector half now, for every query', async () => {
    const found = await foundBy(async (k) => {
      const rows = await run('index', (tx) => nearestScored(tx, query(k), 'fake', where()));
      return rows[0]?.id;
    });
    expect(found).toBe(TRAPS);
  });

  it('ranks every row it read, in place of taking the walk for sorted', async () => {
    const plan = await run('index', (tx) =>
      walkIndex<{ 'QUERY PLAN': string }>(
        tx,
        sql`explain (analyze, costs off, timing off) ${walkQuery(query(0), 'fake', where(), 500)}`,
        WALK_SETTINGS.efSearch,
      ),
    );
    const lines = plan.map((row) => row['QUERY PLAN']);
    expect(lines.filter((line) => line.includes('Presorted Key'))).toEqual([]);
    expect(lines.find((line) => line.includes('CTE Scan on walked'))).toContain('rows=500 ');
  });

  it('leaves no ef_search behind it for the rest of the transaction', async () => {
    const after = await run('index', async (tx) => {
      await nearestScored(tx, query(0), 'fake', where());
      const [row] = await tx.execute<{ ef: string }>(
        sql`select current_setting('hnsw.ef_search') as ef`,
      );
      return row?.ef;
    });
    expect(after).toBe(String(WALK_BEFORE.efSearch));
  });

  it('leaves none behind a walk that met nothing either', async () => {
    const after = await run('index', async (tx) => {
      // A kind none of the crowd has: the walk drops every row it reads.
      const none = filters(['memory'], null, null, {}, { memoryKinds: ['decision'] });
      const rows = await nearestScored(tx, query(0), 'fake', none);
      const [row] = await tx.execute<{ ef: string }>(
        sql`select current_setting('hnsw.ef_search') as ef`,
      );
      return { rows, ef: row?.ef };
    });
    expect(after).toEqual({ rows: [], ef: String(WALK_BEFORE.efSearch) });
  });
});

/** The nearest memory search gives for query k, and how often it walked each of the two indexes. */
async function walked(k: number): Promise<{ first?: string; lists: number; graph: number }> {
  return run('index', async (tx) => {
    // The counts are the session's since it last reported them, earlier transactions' too.
    const scans = async () => {
      const [row] = await tx.execute<{ lists: number; graph: number }>(sql`
        select coalesce(pg_stat_get_xact_numscans(to_regclass(${LISTS_INDEX})), 0)::int as lists,
               pg_stat_get_xact_numscans('chunk_embeddings_embedding_hnsw_idx'::regclass)::int as graph`);
      return row as { lists: number; graph: number };
    };
    const before = await scans();
    const rows = await nearestScored(tx, query(k), 'fake', where());
    const after = await scans();
    return {
      first: rows[0]?.id,
      lists: after.lists - before.lists,
      graph: after.graph - before.graph,
    };
  });
}

// The lists (deploy/selfhost/onebrain-search-index): search moves to them by the index being there
// and valid.
describe('the index of lists', () => {
  it('is not there on a new database, so search walks the graph', async () => {
    expect(await walked(0)).toEqual({ first: nearestOf[0], lists: 0, graph: 1 });
  });

  it('is not read while it is invalid, as a failed concurrent build leaves it', async () => {
    // A unique index over rows that repeat: the build fails and leaves its name behind, invalid.
    await expect(
      fx.admin.execute(
        sql.raw(
          `create unique index concurrently ${LISTS_INDEX} on chunk_embeddings (workspace_id)`,
        ),
      ),
    ).rejects.toThrow();
    try {
      const [left] = await fx.admin.execute<{ valid: boolean }>(sql`
        select indisvalid as valid from pg_index where indexrelid = to_regclass(${LISTS_INDEX})`);
      expect(left?.valid).toBe(false);
      expect(await walked(0)).toEqual({ first: nearestOf[0], lists: 0, graph: 1 });
    } finally {
      await fx.admin.execute(sql.raw(`drop index concurrently ${LISTS_INDEX}`));
    }
  });

  it('is what search walks once it is built, and finds the nearest for every query', async () => {
    // As onebrain-search-index builds it, with lists for this many rows.
    await fx.admin.execute(
      sql.raw(`create index concurrently if not exists ${LISTS_INDEX} on chunk_embeddings
        using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 200)`),
    );
    for (let k = 0; k < TRAPS; k++) {
      expect(await walked(k)).toEqual({ first: nearestOf[k], lists: 1, graph: 0 });
    }
  }, 120_000);

  // Postgres's own defaults, as on a server somebody runs One Brain on: by price alone the planner reads
  // the whole table and sorts it, for it does not count the pages the vectors lie in (TOAST). Recall's
  // cursor took 2 s so at 60,000 vectors and 6 s at 200,000.
  const DEFAULTS = sql`select set_config('random_page_cost', '4', true), set_config('seq_page_cost', '1', true),
    set_config('cpu_tuple_cost', '0.01', true), set_config('cpu_operator_cost', '0.0025', true),
    set_config('cpu_index_tuple_cost', '0.005', true), set_config('effective_cache_size', '4GB', true),
    set_config('cursor_tuple_fraction', '0.1', true), set_config('work_mem', '4MB', true),
    set_config('jit', 'on', true), set_config('jit_above_cost', '100000', true),
    set_config('enable_seqscan', 'on', true), set_config('enable_sort', 'on', true),
    set_config('hnsw.max_scan_tuples', '1000', true)`;
  const WAYS: [string, string | null, SearchExtra, number | undefined][] = [
    ['recall', null, {}, 0.7],
    ['recall in a folder', 'crowd', {}, 0.7],
    ['recall in a scope', null, { scope: ['crowd'] }, 0.7],
    ['recall of a kind', null, { memoryKinds: ['fact'] }, 0.7],
    ['recall since a day', null, { from: new Date('2020-01-01') }, 0.7],
    ['a search', null, {}, undefined],
    ['a search in a folder', 'crowd', {}, undefined],
    ['a search in a scope', null, { scope: ['crowd'] }, undefined],
    ['a search of a kind', null, { memoryKinds: ['fact'] }, undefined],
    ['a search since a day', null, { from: new Date('2020-01-01') }, undefined],
  ];
  it.each(WAYS)(
    'is what %s walks with the settings Postgres comes with, and the graph without it',
    async (_, folder, extra, farthest) => {
      const of = filters(['memory'], folder, null, {}, extra);
      await withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
        await tx.execute(DEFAULTS);
        const counts = async () => {
          const [row] = await tx.execute<{ lists: number; graph: number; table: number }>(sql`
            select pg_stat_get_xact_numscans(to_regclass(${LISTS_INDEX}))::int as lists,
                   pg_stat_get_xact_numscans('chunk_embeddings_embedding_hnsw_idx'::regclass)::int as graph,
                   pg_stat_get_xact_tuples_returned('chunk_embeddings'::regclass)::int as table`);
          return row as { lists: number; graph: number; table: number };
        };
        const known = await reading(tx, of, farthest !== undefined);
        expect({ lists: known.lists, many: known.many, kept: known.kept }).toEqual({
          lists: true,
          many: true,
          kept: null,
        });
        const before = await counts();
        const near = await nearestScored(tx, query(0), 'fake', of, known, farthest);
        const listed = await counts();
        expect(near[0]?.id).toBe(nearestOf[0]);
        expect({
          lists: listed.lists - before.lists,
          graph: listed.graph - before.graph,
          table: listed.table - before.table,
        }).toEqual({ lists: 1, graph: 0, table: 0 });
        await nearestScored(tx, query(0), 'fake', of, { ...known, lists: false }, farthest);
        const graphed = await counts();
        expect({
          lists: graphed.lists - listed.lists,
          graph: graphed.graph - listed.graph,
        }).toEqual({ lists: 0, graph: 1 });
        // Of 24,710 rows, at most those it counts before it walks: one past the rows a walk visits.
        expect(graphed.table - listed.table).toBeLessThanOrEqual(1_001);
        // Every other statement of the search may sort again.
        const [after] = await tx.execute<{ sort: string }>(
          sql`select current_setting('enable_sort') as sort`,
        );
        expect(after?.sort).toBe('on');
      });
    },
  );

  it('is read no wider once it holds two million vectors: recall has half a second in all', async () => {
    // Postgres's own count of the index's rows, as a build or ANALYZE leaves it on a table that big.
    await fx.admin.execute(
      sql`update pg_class set reltuples = 2200000 where oid = to_regclass(${LISTS_INDEX})`,
    );
    const probes = await run('index', async (tx) => {
      await nearestScored(tx, query(0), 'fake', where());
      const [row] = await tx.execute<{ probes: string }>(
        sql`select current_setting('ivfflat.probes') as probes`,
      );
      return Number(row?.probes);
    });
    expect(probes).toBe(100);
    expect(LISTS_WALK.probes).toBe(100);
  });

  // Recall and a search of memories walk the memories' own lists, and a search of files too both parts.
  describe('of memories alone, and of files alone (DEV-35179)', () => {
    const build = (name: string, held: string) =>
      fx.admin.execute(
        sql.raw(`create index concurrently ${name} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_cosine_ops) with (lists = 200)
          where file_chunk ${held}`),
      );
    const drop = (name: string) =>
      fx.admin.execute(sql.raw(`drop index concurrently if exists ${name}`));
    afterAll(async () => {
      await drop(MEMORY_LISTS_INDEX);
      await drop(FILE_LISTS_INDEX);
    });

    /** How often a search of `of` walks each index, and the rows it reads of the table itself. */
    const walks = (of: ReturnType<typeof filters>, farthest?: number) =>
      withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
        await tx.execute(DEFAULTS);
        const counts = async () => {
          const [row] = await tx.execute<Record<'whole' | 'memories' | 'files' | 'table', number>>(
            sql`select ${sql.join(
              [
                ['whole', LISTS_INDEX],
                ['memories', MEMORY_LISTS_INDEX],
                ['files', FILE_LISTS_INDEX],
              ].map(
                ([as, name]) =>
                  sql`coalesce(pg_stat_get_xact_numscans(to_regclass(${name})), 0)::int as ${sql.raw(as as string)}`,
              ),
              sql`, `,
            )}, pg_stat_get_xact_tuples_returned('chunk_embeddings'::regclass)::int as "table"`,
          );
          return row as NonNullable<typeof row>;
        };
        const known = await reading(tx, of, farthest !== undefined);
        const before = await counts();
        const near = await nearestScored(tx, query(0), 'fake', of, known, farthest);
        const after = await counts();
        const [set] = await tx.execute<{ probes: string }>(
          sql`select current_setting('ivfflat.probes') as probes`,
        );
        if (of.values.kinds.includes('memory')) expect(near[0]?.id).toBe(nearestOf[0]);
        return {
          whole: after.whole - before.whole,
          memories: after.memories - before.memories,
          files: after.files - before.files,
          table: after.table - before.table,
          probes: Number(set?.probes),
        };
      });
    const everything = () => filters(['file', 'skill', 'memory'], null, null);
    const WHOLE = { whole: 1, memories: 0, files: 0, table: 0, probes: LISTS_WALK.probes };
    const MEMORIES = { whole: 0, memories: 1, files: 0, table: 0, probes: 130 };
    const BOTH = { ...MEMORIES, files: 1 };
    const files = () => filters(['file', 'skill'], null, null);

    it('are not there on a server that has not built them, and not read while they are invalid', async () => {
      expect(await walks(where(), 0.7)).toEqual(WHOLE);
      expect(await walks(everything())).toEqual(WHOLE);
      await expect(
        fx.admin.execute(
          sql.raw(
            `create unique index concurrently ${MEMORY_LISTS_INDEX} on chunk_embeddings (workspace_id)`,
          ),
        ),
      ).rejects.toThrow();
      expect(await walks(where(), 0.7)).toEqual(WHOLE);
      expect(await walks(where())).toEqual(WHOLE);
      await drop(MEMORY_LISTS_INDEX);
    });

    it('serve what needs memories alone as soon as theirs is there, and the rest once both are', async () => {
      await build(MEMORY_LISTS_INDEX, 'is not true');
      expect(await walks(where(), 0.7)).toEqual(MEMORIES);
      expect(await walks(where())).toEqual(MEMORIES);
      expect(await walks(everything())).toEqual(WHOLE);
      await build(FILE_LISTS_INDEX, 'is true');
      expect(await walks(where(), 0.7)).toEqual(MEMORIES);
      expect(await walks(everything())).toEqual(BOTH);
      // The files here are so few that they are ranked with no walk. One of theirs alone would read 175 lists.
      expect(await walks(files())).toEqual({ ...MEMORIES, memories: 0, probes: 175 });
    }, 120_000);

    it.each(WAYS)(
      'are what %s walks with the settings Postgres comes with, and nothing else',
      async (_, folder, extra, farthest) => {
        expect(await walks(filters(['memory'], folder, null, {}, extra), farthest)).toEqual(
          MEMORIES,
        );
      },
    );

    it('find the nearest for every query, by either way', async () => {
      const first = (of: () => ReturnType<typeof filters>, farthest?: number) => (k: number) =>
        run('index', async (tx) => {
          const known = await reading(tx, of(), farthest !== undefined);
          return (await nearestScored(tx, query(k), 'fake', of(), known, farthest))[0]?.id;
        });
      expect(await foundBy(first(where, 0.7))).toBe(TRAPS);
      expect(await foundBy(first(where))).toBe(TRAPS);
      expect(await foundBy(first(everything))).toBe(TRAPS);
    });

    it('leave the walk to the index of everything again once one is dropped', async () => {
      await drop(FILE_LISTS_INDEX);
      expect(await walks(everything())).toEqual(WHOLE);
      await drop(MEMORY_LISTS_INDEX);
      expect(await walks(where(), 0.7)).toEqual(WHOLE);
    });
  });

  describe('once migrate has dropped the graph (DEV-32571)', () => {
    beforeAll(async () => {
      await runMigrations(fx.database.url);
    }, 120_000);

    it.each(WAYS)(
      '%s finds the nearest from the lists alone',
      async (_, folder, extra, farthest) => {
        const of = filters(['memory'], folder, null, {}, extra);
        await withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
          await tx.execute(DEFAULTS);
          const [graph] = await tx.execute<{ there: boolean }>(
            sql`select to_regclass('chunk_embeddings_embedding_hnsw_idx') is not null as there`,
          );
          expect(graph?.there).toBe(false);
          const known = await reading(tx, of, farthest !== undefined);
          const counts = async () => {
            const [row] = await tx.execute<{ lists: number; table: number }>(sql`
            select pg_stat_get_xact_numscans(to_regclass(${LISTS_INDEX}))::int as lists,
                   pg_stat_get_xact_tuples_returned('chunk_embeddings'::regclass)::int as table`);
            return row as { lists: number; table: number };
          };
          const before = await counts();
          const near = await nearestScored(tx, query(0), 'fake', of, known, farthest);
          const after = await counts();
          expect(near[0]?.id).toBe(nearestOf[0]);
          expect({
            lists: after.lists - before.lists,
            table: after.table - before.table,
          }).toEqual({ lists: 1, table: 0 });
        });
      },
    );
  });
});
