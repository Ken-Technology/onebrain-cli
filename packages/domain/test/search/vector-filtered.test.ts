// DEV-17156, DEV-19110: a vector search narrowed by a folder, a key prefix, a scope, tags, a
// sensitivity, kinds or a time range returns what an exact query returns, even when the HNSW walk
// would end before it met the rows the filter keeps. The test cuts the walk to 100 rows
// (hnsw.max_scan_tuples) and pushes the planner onto the index, as a large table does by
// itself: a folder of 60 chunks among 3,300 came back with none of its 50 nearest.
import type { Caller, Tx } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FILE_LISTS_INDEX,
  type Filter,
  filters,
  fullText,
  type Kind,
  LISTS_INDEX,
  LISTS_WALK,
  listsQuery,
  MEMORY_LISTS_INDEX,
  nearest,
  nearestScored,
  reading,
  type SearchExtra,
} from '../../src/search/query.ts';
import { costOf, numbers, oneOf } from '../helpers.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const ALL: Kind[] = ['file', 'skill', 'memory'];
const WALK = 100; // hnsw.max_scan_tuples in these tests
// The time range the dated memories fall in, as parseQuery gives one: from on, before to.
const MARCH: SearchExtra = {
  from: new Date('2025-03-01T00:00:00Z'),
  to: new Date('2025-04-01T00:00:00Z'),
};
const IN_MARCH = '2025-03-10T12:00:00Z';

let fx: Fixture;

/**
 * A unit vector at cosine similarity s to basis(0), turned k golden angles around it, so the HNSW
 * graph links every row (vector-index.test.ts). s and k are SQL over the row.
 */
const vector = (s: string, k: string) =>
  sql.raw(`(array[${s}, sqrt(1 - (${s}) ^ 2) * cos(${k} * 2.39996323),
    sqrt(1 - (${s}) ^ 2) * sin(${k} * 2.39996323)]::real[] || array_fill(0::real, array[1021]))::halfvec(1024)`);

/** A top-level folder, or a skill when `kind` says so, in workspace `ws`. */
async function folder(path: string, ws: string, kind: 'folder' | 'skill' = 'folder') {
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${ws}, null, ${kind}, ${path}, ${path}, '{}'::uuid[], ${fx.a}, 'workspace', 'open', 'inherit')`);
}

/** A folder (or a skill) of `count` files, each with its current version and one chunk. */
async function files(
  path: string,
  count: number,
  ws = fx.kenso,
  kind: 'folder' | 'skill' = 'folder',
) {
  await folder(path, ws, kind);
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
    select f.workspace_id, f.id, 'file', 'f' || i || '.md', f.path || '/f' || i || '.md', array[f.id], ${fx.a}, 'workspace', 1
      from nodes f, generate_series(1, ${count}) i
     where f.workspace_id = ${ws} and f.path = ${path}`);
  await fx.admin.execute(sql`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
    select n.workspace_id, n.id, 1, '\\x00'::bytea, 'h', 'create', ${fx.a}, 'rest', 1
      from nodes n where n.workspace_id = ${ws} and starts_with(n.path, ${`${path}/`})`);
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select fv.workspace_id, 'file_version', fv.id, fv.node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
      from file_versions fv join nodes n on n.id = fv.node_id
     where n.workspace_id = ${ws} and starts_with(n.path, ${`${path}/`})`);
}

/**
 * `count` accepted memories in `path`, each with one chunk, valid from `validFrom` (now when
 * unset), of `kind` (none when unset).
 */
async function memories(
  path: string,
  count: number,
  opts: { ws?: string; validFrom?: string; kind?: string } = {},
) {
  const ws = opts.ws ?? fx.kenso;
  const validFrom = opts.validFrom ?? new Date().toISOString();
  const tag = `m-${path}-${validFrom}-${opts.kind ?? 'fact'}`;
  await fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, kind, author_principal_id, dedupe_key)
    select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${validFrom}::timestamptz, ${opts.kind ?? null},
           ${fx.a}, ${tag} || '-' || i
      from nodes f, generate_series(1, ${count}) i
     where f.workspace_id = ${ws} and f.path = ${path}`);
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
      from memories m
     where m.workspace_id = ${ws} and starts_with(m.dedupe_key, ${`${tag}-`})`);
}

/** Tags and a sensitivity on the files `where` picks (over `n`) in kenso. */
async function meta(where: SQL, tags: string[], sensitivity: string | null) {
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, tags, sensitivity, updated_by)
    select n.id, n.workspace_id, ${`{${tags.join(',')}}`}::text[], ${sensitivity}, ${fx.a}
      from nodes n where n.workspace_id = ${fx.kenso} and n.kind = 'file' and ${where}
    on conflict (node_id) do update
      set tags = node_meta.tags || excluded.tags, sensitivity = coalesce(excluded.sensitivity, node_meta.sensitivity)`);
}

/** Embeds every chunk of `ws` that `where` picks and has no vector yet, at similarity low to low + span. */
async function embed(where: SQL, low: number, span: number, ws = fx.kenso) {
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
    select c.workspace_id, c.id, c.node_id, c.owner_principal_id, 'fake',
           ${vector(`${low} + ${span} * ((k * 0.6180339887) - floor(k * 0.6180339887))`, 'k')}
      from (select c.*, row_number() over (order by c.id) + (select count(*) from chunk_embeddings) as k
              from chunks c left join nodes n on n.id = c.node_id
             where c.workspace_id = ${ws} and ${where}
               and not exists (select 1 from chunk_embeddings e where e.chunk_id = c.id)) c`);
}

beforeAll(async () => {
  fx = await setup();
  await files('big', 3000); // 3,000 file chunks, nearer to the query than most others
  await files('small', 60);
  await files('mixed', 40); // 40 files among 200 memories
  await memories('mixed', 200);
  const privates: string[] = [];
  for (let i = 0; i < 5; i++) privates.push(await fx.memory(`Private ${i}`, null, 'accepted')); // a@test's, no folder
  // DEV-19110. Two of a@test's memories with no folder, one a decision, and 60 of a folder's 275,
  // 20 of those decisions, are from March 2025; the rest are from now, 15 of them decisions.
  await fx.admin.execute(
    sql`update memories set valid_from = ${IN_MARCH}::timestamptz where id in (${privates[0]}, ${privates[1]})`,
  );
  await fx.admin.execute(sql`update memories set kind = 'decision' where id = ${privates[0]}`);
  await folder('diary', fx.kenso);
  await memories('diary', 200);
  await memories('diary', 15, { kind: 'decision' });
  await memories('diary', 40, { validFrom: IN_MARCH });
  await memories('diary', 20, { validFrom: IN_MARCH, kind: 'decision' });
  await files('kit', 40, fx.kenso, 'skill'); // a skill's 40 files
  // The tag rare on 30 files of big and 30 of small, also confidential; the tag common on all of big.
  await meta(sql`starts_with(n.path, 'big/')`, ['common'], null);
  const firstThirty = (path: string) => sql`n.id in (select x.id from nodes x
    where x.workspace_id = ${fx.kenso} and starts_with(x.path, ${`${path}/`}) order by x.path limit 30)`;
  await meta(firstThirty('big'), ['rare'], 'confidential');
  await meta(firstThirty('small'), ['rare'], 'confidential');
  await embed(sql`starts_with(n.path, 'big/')`, 0.55, 0.44);
  await embed(sql`n.path = 'mixed'`, 0.55, 0.44);
  await embed(sql`true`, 0.35, 0.6);
  // In other: 10 files, 200 memories from January 2024 and 40 from March 2025. Its vectors are few
  // among kenso's, which the walk also visits and row-level security drops.
  await files('notes', 10, fx.other);
  await folder('journal', fx.other);
  await memories('journal', 200, { ws: fx.other, validFrom: '2024-01-15T12:00:00Z' });
  await memories('journal', 40, { ws: fx.other, validFrom: IN_MARCH });
  await embed(sql`true`, 0.35, 0.6, fx.other);
  await fx.admin.execute(
    sql`analyze nodes, node_meta, chunks, chunk_embeddings, file_versions, memories`,
  );
}, 300_000);
afterAll(() => fx?.close());

/**
 * nearest as `caller`, with the walk cut to `walk` rows and the planner pushed onto the index for
 * this transaction: on tables this small it would read every row and sort, which is exact by itself.
 * `walks` is how many times the HNSW index was read, `dated` memories_valid_from_idx, and
 * `statements` how many statements nearest ran.
 */
const run = (where: Filter, caller: Caller = fx.asA, walk = WALK) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(walk)}, true),
                                set_config('enable_seqscan', 'off', true),
                                set_config('enable_sort', 'off', true)`);
    const scans = async () => {
      const [row] = await tx.execute<{ walks: number; dated: number }>(sql`
        select pg_stat_get_xact_numscans('chunk_embeddings_embedding_hnsw_idx'::regclass)::int as walks,
               coalesce(pg_stat_get_xact_numscans(to_regclass('memories_valid_from_idx')), 0)::int as dated`);
      return row ?? { walks: 0, dated: 0 };
    };
    const before = await scans();
    let statements = 0;
    const counted = new Proxy(tx, {
      get: (target, key) =>
        key === 'execute'
          ? (...args: Parameters<Tx['execute']>) => {
              statements += 1;
              return target.execute(...args);
            }
          : Reflect.get(target, key),
    });
    const ids = await nearest(counted, basis(0), 'fake', where);
    const after = await scans();
    return {
      ids,
      walks: after.walks - before.walks,
      dated: after.dated - before.dated,
      statements,
    };
  });
const search = async (where: Filter, caller: Caller = fx.asA, walk = WALK) => {
  const { ids, walks } = await run(where, caller, walk);
  return { ids, walks };
};

/**
 * run, with the plan of each statement nearest ran, in order, made in the same transaction and
 * under the same settings: on tables this small the planner would read memories whole otherwise.
 */
const explained = (where: Filter, caller: Caller = fx.asA, walk = WALK) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(walk)}, true),
                                set_config('enable_seqscan', 'off', true),
                                set_config('enable_sort', 'off', true)`);
    const walks = async () => {
      const [row] = await tx.execute<{ n: number }>(sql`
        select pg_stat_get_xact_numscans('chunk_embeddings_embedding_hnsw_idx'::regclass)::int as n`);
      return row?.n ?? 0;
    };
    const before = await walks();
    const seen: SQL[] = [];
    const spy = new Proxy(tx, {
      get: (target, key) =>
        key === 'execute'
          ? (query: SQL) => {
              seen.push(query);
              return target.execute(query);
            }
          : Reflect.get(target, key),
    });
    const ids = await nearest(spy, basis(0), 'fake', where);
    const after = await walks();
    const plans: string[] = [];
    for (const query of seen) {
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${query}`);
      plans.push(rows.map((row) => row['QUERY PLAN']).join('\n'));
    }
    return { ids, walks: after - before, statements: seen.length, plans };
  });

/**
 * The answer by brute force, as the admin: every chunk of `ws` that `where` keeps (over `c`, its
 * node `n` and its memory `m`), ranked, the floor applied.
 */
async function bruteForce(where: SQL, ws = fx.kenso): Promise<string[]> {
  return fx.admin.transaction(async (tx) => {
    await tx.execute(sql`select set_config('enable_indexscan', 'off', true)`);
    const rows = await tx.execute<{ id: string }>(sql`
      select id from (
        select c.id, e.embedding <=> ${`[${basis(0).join(',')}]`}::halfvec(1024) as distance
          from chunk_embeddings e join chunks c on c.id = e.chunk_id
          left join nodes n on n.id = c.node_id
          left join memories m on c.owner_kind = 'memory' and m.id = c.owner_id
         where c.workspace_id = ${ws} and e.model_id = 'fake' and ${where}
         order by distance, c.id limit 50) x
      where distance <= 0.7 order by distance, id`);
    return rows.map((row) => row.id);
  });
}
const underSmall = sql`starts_with(n.path, 'small/')`;
const inMarch = sql`m.valid_from >= '2025-03-01' and m.valid_from < '2025-04-01'`;
const tagged = (tag: string) =>
  sql`exists (select 1 from node_meta nm where nm.node_id = n.id and ${tag} = any(nm.tags))`;

describe('a filtered vector search', () => {
  it('ranks every chunk of a folder that holds fewer than the walk visits, without the index', async () => {
    const exact = await bruteForce(underSmall);
    expect(exact).toHaveLength(50);
    expect(await search(filters(ALL, 'small', null))).toEqual({ ids: exact, walks: 0 });
  });

  it('does so for a key path prefix', async () => {
    const asKey = { ...fx.asA, pathPrefix: 'small/' };
    expect((await search(filters(ALL, null, asKey.pathPrefix), asKey)).ids).toEqual(
      await bruteForce(underSmall),
    );
  });

  it("does so for a scope, the caller's memories with no folder included", async () => {
    const exact = await bruteForce(
      sql`(starts_with(n.path, 'small/') or (c.node_id is null and c.owner_principal_id = ${fx.a}))`,
    );
    expect(exact.length).toBe(50);
    expect(await search(filters(ALL, null, null, {}, { scope: ['small'] }))).toEqual({
      ids: exact,
      walks: 0,
    });
  });

  it('does so for a folder inside a scope, which leaves the memories with no folder out', async () => {
    expect(await search(filters(ALL, 'small', null, {}, { scope: ['small', 'big'] }))).toEqual({
      ids: await bruteForce(underSmall),
      walks: 0,
    });
  });

  it('counts only the files when it asks for files: 40 files among 200 memories', async () => {
    const exact = await bruteForce(
      sql`starts_with(n.path, 'mixed/') and c.owner_kind = 'file_version'`,
    );
    expect(exact).toHaveLength(40);
    expect(await search(filters(['file'], 'mixed', null))).toEqual({ ids: exact, walks: 0 });
  });

  it('keeps the index for a folder with more chunks than the walk visits, and with no path', async () => {
    const big = await search(filters(ALL, 'big', null));
    expect(big.walks).toBeGreaterThan(0);
    expect(big.ids).toHaveLength(50); // the walk meets 50 of a share that large
    expect((await search(filters(ALL, null, null))).walks).toBeGreaterThan(0);
  });
});

// DEV-19110: the same for tags, a sensitivity, kinds and a time range, alone or with a path.
describe('a vector search narrowed by tags, kinds or a time range', () => {
  it('ranks every file a tag spread over two folders keeps, without the index', async () => {
    const exact = await bruteForce(tagged('rare'));
    expect(exact).toHaveLength(50); // 50 of the 60
    expect(await search(filters(ALL, null, null, { tags: ['rare'] }))).toEqual({
      ids: exact,
      walks: 0,
    });
  });

  it('does so for a sensitivity, and for a tag inside a folder', async () => {
    expect(await search(filters(ALL, null, null, { sensitivity: ['confidential'] }))).toEqual({
      ids: await bruteForce(sql`exists (select 1 from node_meta nm
        where nm.node_id = n.id and nm.sensitivity = 'confidential')`),
      walks: 0,
    });
    const exact = await bruteForce(sql`${tagged('rare')} and ${underSmall}`);
    expect(exact).toHaveLength(30);
    expect(await search(filters(ALL, 'small', null, { tags: ['rare'] }))).toEqual({
      ids: exact,
      walks: 0,
    });
  });

  it('keeps the index for a tag on more files than the walk visits', async () => {
    const common = await search(filters(ALL, null, null, { tags: ['common'] }));
    expect(common.walks).toBeGreaterThan(0);
    expect(common.ids).toHaveLength(50);
  });

  it("ranks a skill's files exactly when only skills are asked for", async () => {
    const exact = await bruteForce(sql`starts_with(n.path, 'kit/')`);
    expect(exact).toHaveLength(40);
    expect(await search(filters(['skill'], null, null))).toEqual({ ids: exact, walks: 0 });
  });

  it("ranks every memory of a time range exactly, the caller's with no folder included", async () => {
    const exact = await bruteForce(sql`c.owner_kind = 'memory' and ${inMarch}`);
    expect(exact).toHaveLength(50); // 50 of the 62
    const { ids, walks, dated } = await run(filters(['memory'], null, null, {}, MARCH));
    expect({ ids, walks }).toEqual({ ids: exact, walks: 0 });
    expect(dated).toBeGreaterThan(0); // the range's memories, read through their index
  });

  it('does so for a kind of memory in that range, and for a range inside a folder or a scope', async () => {
    const decisions = await bruteForce(
      sql`c.owner_kind = 'memory' and ${inMarch} and m.kind = 'decision'`,
    );
    expect(decisions).toHaveLength(21); // the folder's 20 and a@test's one with no folder
    expect(
      await search(filters(['memory'], null, null, {}, { ...MARCH, memoryKinds: ['decision'] })),
    ).toEqual({ ids: decisions, walks: 0 });
    // A scope keeps a@test's memories with no folder.
    expect(
      await search(
        filters(
          ['memory'],
          null,
          null,
          {},
          { ...MARCH, memoryKinds: ['decision'], scope: ['diary'] },
        ),
      ),
    ).toEqual({ ids: decisions, walks: 0 });
    // The folder alone holds 275 memories, more than the walk visits; 60 of them are from March.
    const diary = await bruteForce(sql`n.path = 'diary' and ${inMarch}`);
    expect(diary).toHaveLength(50);
    expect(await search(filters(ALL, 'diary', null, {}, MARCH))).toEqual({
      ids: diary,
      walks: 0,
    });
  });

  it('counts only the kind of memory asked for: 15 decisions among 418 memories since June 2025', async () => {
    const since = sql`m.valid_from >= '2025-06-01'`;
    expect((await bruteForce(sql`c.owner_kind = 'memory' and ${since}`)).length).toBe(50);
    const exact = await bruteForce(
      sql`c.owner_kind = 'memory' and ${since} and m.kind = 'decision'`,
    );
    expect(exact).toHaveLength(15);
    const june = { from: new Date('2025-06-01T00:00:00Z'), memoryKinds: ['decision' as const] };
    expect(await search(filters(['memory'], null, null, {}, june))).toEqual({
      ids: exact,
      walks: 0,
    });
  });

  it('counts every file beside the memories of the range, which it never drops', async () => {
    // other: 10 files and the 40 memories from March, among the 200 from January 2024.
    const exact = await bruteForce(sql`(c.owner_kind = 'file_version' or ${inMarch})`, fx.other);
    expect(exact).toHaveLength(50);
    expect(await search(filters(ALL, null, null, {}, MARCH), fx.asAInOther)).toEqual({
      ids: exact,
      walks: 0,
    });
    // Files only, in a workspace of few files.
    const notes = await bruteForce(sql`c.owner_kind = 'file_version'`, fx.other);
    expect(notes).toHaveLength(10);
    expect(await search(filters(['file'], null, null), fx.asAInOther)).toEqual({
      ids: notes,
      walks: 0,
    });
    // kenso: 3,140 files, so the walk.
    const many = await search(filters(ALL, null, null, {}, MARCH));
    expect(many.walks).toBeGreaterThan(0);
    expect(many.ids).toHaveLength(50);
  });

  it('runs no count for a search no filter narrows when its walk meets 50 rows', async () => {
    for (const where of [
      filters(ALL, null, null),
      filters(['file', 'memory'], null, null),
      filters(ALL, null, null, {}, { memoryKinds: ['decision'], includeArchived: true }),
    ]) {
      const { ids, walks, statements } = await run(where);
      expect({ walks, statements }).toEqual({ walks: 1, statements: 2 }); // iterative scan, walk
      expect(ids).toHaveLength(50);
    }
  });

  // DEV-19396: the walk meets few of kenso's 480 memories among its 3,140 files.
  it('counts no memories after a short memories-only walk when the statistics say there are more than it visits', async () => {
    const { walks, statements } = await run(filters(['memory'], null, null));
    // estimate, walk, kenso's memories as the statistics see them: 480, over the walk's 100
    expect({ walks, statements }).toEqual({ walks: 1, statements: 3 });
  });

  it('ranks a kind of memory exactly when the walk met too few of it and the memories are no more than it visits', async () => {
    // A walk of 600 rows: kenso's 3,620 vectors are over twice that, so it walks with no count first,
    // and meets few of its 36 decisions, which are fewer than 600, so they are ranked.
    const exact = await bruteForce(sql`c.owner_kind = 'memory' and m.kind = 'decision'`);
    expect(exact).toHaveLength(36); // a@test's one with no folder, the folder's 15 and 20
    const { ids, walks, statements } = await run(
      filters(['memory'], null, null, {}, { memoryKinds: ['decision'] }),
      fx.asA,
      600,
    );
    // estimate, walk, the decisions' count, exact: a kind asked for needs no memories' estimate
    expect({ ids, walks, statements }).toEqual({ ids: exact, walks: 1, statements: 4 });
  });

  it('has the kind index as 364-search-memory-kinds.sql states it, on the column', async () => {
    // onebrain_deploy.index skips a name that exists, so an index built by hand on a server must be
    // stated exactly so.
    const [index] = await fx.admin.execute<{ def: string }>(
      sql`select pg_get_indexdef('memories_kind_created_idx'::regclass) as def`,
    );
    expect(index?.def).toBe(
      'CREATE INDEX memories_kind_created_idx ON public.memories USING btree (workspace_id, kind, created_at DESC, id DESC)',
    );
  });

  // DEV-22156: kenso's 480 memories are over the walk's 100, so with no kind the walk's rows stand
  // (above). A kind asked for is counted on its own, through memories_kind_created_idx.
  it('ranks a rare kind exactly in a workspace of more memories than the walk visits, through the kind index', async () => {
    const exact = await bruteForce(sql`c.owner_kind = 'memory' and m.kind = 'decision'`);
    expect(exact).toHaveLength(36);
    const decisions = filters(['memory'], null, null, {}, { memoryKinds: ['decision'] });
    const { ids, walks, statements, plans } = await explained(decisions);
    expect({ ids, walks, statements }).toEqual({ ids: exact, walks: 1, statements: 4 }); // estimate, walk, count, exact
    // The count and the ranking read the decisions through the kind index, the kind in its index
    // condition: coalesce(kind, 'fact') would stay a filter under row-level security, and the
    // index would read every memory of the workspace.
    for (const plan of plans.slice(2)) {
      expect(plan).toMatch(
        /Index Cond: \(\(workspace_id = '[^']+'::uuid\) AND \(kind = ANY \('\{"?decision"?\}'::text\[\]\)\)\)/,
      );
      expect(plan).toContain('memories_kind_created_idx');
      expect(plan).toContain('Index Scan using chunks_owner_unique on chunks');
      expect(plan).not.toMatch(/Seq Scan on (memories|chunks|chunk_embeddings)\b/);
    }
  });

  it("keeps the walk's rows when the kind holds more memories than the walk visits", async () => {
    // kenso's 444 facts: 4 of a@test's memories with no folder and the folders' 440, none with a kind.
    const [facts] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from memories where workspace_id = ${fx.kenso} and kind is null`,
    );
    expect(facts?.n).toBe(444);
    const { ids, walks, statements } = await run(
      filters(['memory'], null, null, {}, { memoryKinds: ['fact'] }),
    );
    expect({ walks, statements }).toEqual({ walks: 1, statements: 3 }); // estimate, walk, count
    expect(ids.length).toBeLessThan(50); // the short walk's rows
  });

  it("reads a range's vectors memory by memory, also when the range holds most memories", async () => {
    // On a large table the planner hashed a week's memories and read every chunk to probe
    // them, in the count and in the exact ranking, which has no limit. Here a range over most of the
    // memories makes it estimate the same way; each memory's vectors read by its id cannot.
    const plans = await withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
      const seen: SQL[] = [];
      const spy = new Proxy(tx, {
        get: (target, key) =>
          key === 'execute'
            ? (query: SQL) => {
                seen.push(query);
                return target.execute(query);
              }
            : Reflect.get(target, key),
      });
      const since = { from: new Date('2025-01-01T00:00:00Z') };
      await nearest(spy, basis(0), 'fake', filters(['memory'], null, null, {}, since));
      const out: string[] = [];
      for (const query of seen) {
        const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${query}`);
        out.push(rows.map((row) => row['QUERY PLAN']).join('\n'));
      }
      return out;
    });
    expect(plans).toHaveLength(3); // what search asks first, the count, the exact ranking
    for (const plan of plans.slice(1)) {
      expect(plan).toContain('Index Scan using chunks_owner_unique on chunks');
      expect(plan).not.toMatch(/Seq Scan on (chunks|chunk_embeddings)\b/);
    }
  });
});

// DEV-19177: with no filter at all, a workspace that holds few of the index's vectors. Here the walk
// visits 300 rows: other's 250 vectors are within it, as a real walk's 20,000 hold a workspace of
// a few thousand in a table of over a million, and the walk meets about 300 x 250 / 3,900 = 19 of
// them, under the 50.
const WIDE = 300;

/** What workspace_vectors_estimate() gives `caller`. */
const estimate = (caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    const [row] = await tx.execute<{ n: string | null }>(
      sql`select workspace_vectors_estimate() as n`,
    );
    return row?.n === null || row?.n === undefined ? null : Number(row.n);
  });

describe('a vector search in a workspace that holds few of the vectors', () => {
  it('ranks every vector of the workspace exactly, with no filter', async () => {
    const exact = await bruteForce(sql`true`, fx.other);
    expect(exact).toHaveLength(50);
    expect(await search(filters(ALL, null, null), fx.asAInOther, WIDE)).toEqual({
      ids: exact,
      walks: 0,
    });
  });

  it('does so for memories only, and for memory kinds with archived memories', async () => {
    const exact = await bruteForce(sql`c.owner_kind = 'memory'`, fx.other);
    expect(exact).toHaveLength(50);
    expect(await search(filters(['memory'], null, null), fx.asAInOther, WIDE)).toEqual({
      ids: exact,
      walks: 0,
    });
    const facts = filters(ALL, null, null, {}, { memoryKinds: ['fact'], includeArchived: true });
    expect(await search(facts, fx.asAInOther, WIDE)).toEqual({
      ids: await bruteForce(sql`true`, fx.other),
      walks: 0,
    });
  });

  it('walks with no count in a workspace the statistics say holds over twice the limit', async () => {
    // ANALYZE read every row of a table this small, so the estimate is the count.
    const [kenso] = await fx.admin.execute<{ n: string }>(
      sql`select count(*) as n from chunk_embeddings where workspace_id = ${fx.kenso}`,
    );
    expect(await estimate(fx.asA)).toBe(Number(kenso?.n));
    expect(await estimate(fx.asAInOther)).toBe(250);
    const { ids, walks, statements } = await run(filters(ALL, null, null), fx.asA, WIDE);
    expect({ walks, statements }).toEqual({ walks: 1, statements: 2 }); // estimate, walk
    expect(ids).toHaveLength(50);
  });

  // It adds a workspace, which the statistics have not seen until the next test analyzes.
  it('counts a workspace the statistics have not seen, and ranks it exactly', async () => {
    const [org] = await fx.admin.execute<{ id: string }>(
      sql`select organization_id as id from workspaces where id = ${fx.kenso}`,
    );
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug) values (${org?.id}, 'fresh', 'fresh') returning id`);
    const fresh = row?.id as string;
    await fx.admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${fresh}, ${fx.a}, 'editor')`,
    );
    await files('docs', 5, fresh);
    await folder('log', fresh);
    await memories('log', 60, { ws: fresh });
    await embed(sql`true`, 0.35, 0.6, fresh);
    const asAInFresh: Caller = { ...fx.asA, workspaceId: fresh, workspaceSlug: 'fresh' };
    const exact = await bruteForce(sql`true`, fresh);
    expect(exact).toHaveLength(50);
    const { ids, walks, statements } = await run(filters(ALL, null, null), asAInFresh, WIDE);
    expect({ ids, walks }).toEqual({ ids: exact, walks: 0 });
    expect(statements).toBe(3); // estimate, count, exact
    expect(await estimate(asAInFresh)).toBeNull(); // not analyzed since
  });

  // DEV-19396. Last in the file: it adds a workspace and analyzes.
  it('ranks the memories of a workspace of mostly files exactly when the walk met too few', async () => {
    // heavy: 700 files and 60 memories. The statistics say it holds over twice the walk's 300, so a
    // memories-only search walks with no count, and meets about 300 x 60 / 4,700 = 4 of them.
    const [org] = await fx.admin.execute<{ id: string }>(
      sql`select organization_id as id from workspaces where id = ${fx.kenso}`,
    );
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug) values (${org?.id}, 'heavy', 'heavy') returning id`);
    const heavy = row?.id as string;
    await fx.admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${heavy}, ${fx.a}, 'editor')`,
    );
    await files('docs', 700, heavy);
    await folder('log', heavy);
    await memories('log', 60, { ws: heavy });
    await embed(sql`true`, 0.35, 0.6, heavy);
    await fx.admin.execute(sql`analyze nodes, chunks, chunk_embeddings, file_versions, memories`);
    const asAInHeavy: Caller = { ...fx.asA, workspaceId: heavy, workspaceSlug: 'heavy' };
    expect(await estimate(asAInHeavy)).toBe(760);
    const [memoryEstimate] = await withPrincipal(fx.ctx.db, asAInHeavy, (tx: Tx) =>
      tx.execute<{ n: string }>(sql`select workspace_memories_estimate() as n`),
    );
    expect(Number(memoryEstimate?.n)).toBe(60);
    const exact = await bruteForce(sql`c.owner_kind = 'memory'`, heavy);
    expect(exact).toHaveLength(50);
    const plans = await withPrincipal(fx.ctx.db, asAInHeavy, async (tx: Tx) => {
      await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(WIDE)}, true),
                                  set_config('enable_seqscan', 'off', true),
                                  set_config('enable_sort', 'off', true)`);
      const seen: SQL[] = [];
      const spy = new Proxy(tx, {
        get: (target, key) =>
          key === 'execute'
            ? (query: SQL) => {
                seen.push(query);
                return target.execute(query);
              }
            : Reflect.get(target, key),
      });
      const ids = await nearest(spy, basis(0), 'fake', filters(['memory'], null, null));
      expect(ids).toEqual(exact);
      expect(seen).toHaveLength(5); // estimate, walk, the memories' estimate, count, exact
      // The count and the ranking read the memories, then each one's chunks and vectors by id, not
      // the workspace's file vectors, whatever the planner may choose.
      await tx.execute(sql`select set_config('enable_seqscan', 'on', true),
                                  set_config('enable_sort', 'on', true)`);
      const out: string[] = [];
      for (const query of seen.slice(3)) {
        const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${query}`);
        out.push(rows.map((r) => r['QUERY PLAN']).join('\n'));
      }
      return out;
    });
    for (const plan of plans) {
      expect(plan).toContain('Index Scan using chunks_owner_unique on chunks');
      expect(plan).not.toMatch(/Seq Scan on (chunks|chunk_embeddings)\b/);
    }
    // DEV-22156: its facts asked for, which are its 60 memories with no kind, through the kind index.
    const facts = await run(
      filters(['memory'], null, null, {}, { memoryKinds: ['fact'] }),
      asAInHeavy,
      WIDE,
    );
    // estimate, walk, the facts' count, exact
    expect(facts).toMatchObject({ ids: exact, walks: 1, statements: 4 });
  });
});

// DEV-33138: a filter that keeps few rows of a big table. chunks_kept (401-search-kept.sql) names them.
const MARCH_DECISIONS: SearchExtra = { ...MARCH, memoryKinds: ['decision'] };
const NARROW: [string, Kind[], string | null, SearchExtra][] = [
  ['a time range', ['memory'], null, MARCH],
  ['a kind', ['memory'], null, { memoryKinds: ['decision'] }],
  ['no kind, which reads as fact', ['memory'], null, { memoryKinds: ['fact'] }],
  ['a kind in a range', ['memory'], null, MARCH_DECISIONS],
  ['a kind in a range, with every file', ALL, null, MARCH_DECISIONS],
  ['a folder', ['memory'], 'diary', {}],
  ['a folder of files and memories', ALL, 'mixed', {}],
  ['a range in a folder', ['memory'], 'diary', MARCH],
  ['a scope', ['memory'], null, { scope: ['diary'] }],
  ['a scope inside a folder', ALL, 'small', { scope: ['small', 'big'] }],
  ['a range in a scope', ['memory'], null, { ...MARCH, scope: ['diary'] }],
  [
    'a kind, the archived too',
    ['memory'],
    null,
    { memoryKinds: ['decision'], includeArchived: true },
  ],
  ['files alone', ['file'], 'mixed', {}],
  ['nothing but what the caller may read', ['memory'], null, {}],
];

const texts = (of: string[] = []) => sql`${`{${of.join(',')}}`}::text[]`;
/** What chunks_kept answers for `where`: at most `most` chunks, from at most `read` memories. */
const kept = (where: Filter, caller: Caller, most = 10_000, read = 40_000) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    const v = where.values;
    const at = (date: Date | null) => sql`${date?.toISOString() ?? null}::timestamptz`;
    const [row] = await tx.execute<{ ids: string[] | null }>(sql`
      select chunks_kept(${most}, ${read}, ${texts(v.kinds)}, ${texts(v.under)}, ${texts(v.scope)},
        ${v.includeArchived}, ${at(v.from)}, ${at(v.to)}, ${texts(v.memoryKinds)}) as ids`);
    return row?.ids ?? null;
  });
/** The chunks `where` keeps, as the caller reads them. */
const keeps = (where: Filter, caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      select c.id from chunks c left join nodes n on n.id = c.node_id
        left join file_versions fv on c.owner_kind = 'file_version' and fv.id = c.owner_id
        left join memories m on c.owner_kind = 'memory' and m.id = c.owner_id
       where ${where}`);
    return rows.map((row) => row.id);
  });
const readableOf = (ids: string[], caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    const [row] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from chunks where id = any(${`{${ids.join(',')}}`}::uuid[])`,
    );
    return row?.n;
  });

describe('chunks_kept', () => {
  // A member who may not read mixed, nor a@test's memories with no folder.
  let asB: Caller;
  beforeAll(async () => {
    const [b] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
    const id = b?.id as string;
    await fx.admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`,
    );
    asB = { ...fx.asA, principalId: id, actsAs: id, displayName: 'b@test', email: 'b@test' };
    await fx.admin.execute(
      sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'mixed'`,
    );
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select workspace_id, id, 'principal', ${fx.a}, 'view' from nodes
       where workspace_id = ${fx.kenso} and path = 'mixed'`);
    expect(await keeps(filters(ALL, 'mixed', null), asB)).toEqual([]);
    expect((await keeps(filters(ALL, 'mixed', null), fx.asA)).length).toBe(240);
  });

  it.each(NARROW)(
    'names every chunk of %s that the caller may read, and no other',
    async (_, kinds, folder, extra) => {
      const where = filters(kinds, folder, null, {}, extra);
      for (const caller of [fx.asA, asB]) {
        const ids = (await kept(where, caller)) as string[];
        const wanted = await keeps(where, caller);
        expect(new Set(ids).size).toBe(ids.length);
        expect(wanted.filter((id) => !ids.includes(id))).toEqual([]);
        expect(await readableOf(ids, caller)).toBe(ids.length);
        // With no file among them they are the filter's own: what a file's older version holds, search drops.
        if (!kinds.includes('file')) expect(ids.length).toBe(wanted.length);
      }
    },
  );

  it('leaves out a memory of the range that an access rule hides from the caller, and one with no folder of another person', async () => {
    const where = filters(['memory'], null, null, {}, MARCH);
    const before = (await kept(where, fx.asA)) as string[];
    const [hidden] = await fx.admin.execute<{ id: string; owner: string }>(sql`
      select c.id, m.id as owner from memories m join chunks c on c.owner_id = m.id
       where m.workspace_id = ${fx.kenso} and ${inMarch} and m.folder_node_id is not null limit 1`);
    expect(before).toContain(hidden?.id);
    const keyed = (keys: SQL) =>
      fx.admin.execute(sql`update memories set access_keys = ${keys} where id = ${hidden?.owner}`);
    await keyed(sql`array[gen_random_uuid()]`);
    try {
      expect((await kept(where, fx.asA))?.sort()).toEqual(
        before.filter((id) => id !== hidden?.id).sort(),
      );
    } finally {
      await keyed(sql`null`);
    }
    // a@test's two with no folder are a@test's alone.
    expect(before.length - ((await kept(where, asB)) as string[]).length).toBe(2);
  });

  // DEV-33138: the range and the kind were counted in their index alone, every memory of the
  // workspace, and a folder by every chunk in it. So what b@test may not read chose between ids and null.
  it('answers ids or null by what the caller may read alone, whatever a rule hides, waits for a decision or is private to another', async () => {
    const of = {
      march: filters(['memory'], null, null, {}, MARCH),
      decisions: filters(['memory'], null, null, {}, { memoryKinds: ['decision'] }),
      both: filters(['memory'], null, null, {}, MARCH_DECISIONS),
      diary: filters(['memory'], 'diary', null),
    };
    const size = async (ids: Promise<string[] | null>) => (await ids)?.length ?? null;
    // What b@test may read of each: a@test's two with no folder, one of them a decision, are not theirs.
    const own = {
      march: (await keeps(of.march, asB)).length,
      decisions: (await keeps(of.decisions, asB)).length,
      both: (await keeps(of.both, asB)).length,
      diary: (await keeps(of.diary, asB)).length,
    };
    expect(own).toEqual({ march: 60, decisions: 35, both: 20, diary: 275 });
    const answers = async () => ({
      // May read through exactly as many memories as are b@test's, and one fewer.
      march: await size(kept(of.march, asB, own.march, own.march)),
      marchFewer: await size(kept(of.march, asB, own.march, own.march - 1)),
      decisions: await size(kept(of.decisions, asB, own.decisions, own.decisions)),
      decisionsFewer: await size(kept(of.decisions, asB, own.decisions, own.decisions - 1)),
      both: await size(kept(of.both, asB, own.both, own.decisions)),
      // May read through all of b@test's memories, and keep exactly as many, and one fewer.
      marchAll: await size(kept(of.march, asB, own.march)),
      marchAllFewer: await size(kept(of.march, asB, own.march - 1)),
      bothAll: await size(kept(of.both, asB, own.both)),
      diary: await size(kept(of.diary, asB, own.diary)),
      diaryFewer: await size(kept(of.diary, asB, own.diary - 1)),
    });
    const wanted = {
      march: own.march,
      marchFewer: null,
      decisions: own.decisions,
      decisionsFewer: null,
      both: own.both,
      marchAll: own.march,
      marchAllFewer: null,
      bothAll: own.both,
      diary: own.diary,
      diaryFewer: null,
    };
    expect(await answers()).toEqual(wanted);

    // In the folder b@test reads, all decisions of March: 30 a rule hides, 30 that wait for their
    // decision with a@test, 30 that wait with nobody. And 30 more of a@test's own with no folder.
    const [rule] = await fx.admin.execute<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[]) returning id`);
    const keys = [rule?.id as string, fx.a, '00000000-0000-0000-0000-000000000000'];
    try {
      for (const key of keys) {
        await fx.admin.execute(sql`
          insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, kind,
                                author_principal_id, dedupe_key, access_keys)
          select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${IN_MARCH}::timestamptz, 'decision',
                 ${fx.a}, 'hidden-' || ${key} || '-' || i, array[${key}]::uuid[]
            from nodes f, generate_series(1, 30) i
           where f.workspace_id = ${fx.kenso} and f.path = 'diary'`);
      }
      await fx.admin.execute(sql`
        insert into memories (workspace_id, owner_principal_id, text_enc, status, valid_from, kind,
                              author_principal_id, dedupe_key)
        select ${fx.kenso}, ${fx.a}, '\\x00'::bytea, 'accepted', ${IN_MARCH}::timestamptz, 'decision',
               ${fx.a}, 'hidden-own-' || i
          from generate_series(1, 30) i`);
      await fx.admin.execute(sql`
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                            text_enc, search)
        select m.workspace_id, 'memory', m.id, m.folder_node_id, m.owner_principal_id, 0,
               '\\x00'::bytea, to_tsvector('english', 'x')
          from memories m
         where m.workspace_id = ${fx.kenso} and starts_with(m.dedupe_key, 'hidden-')`);
      // None of them is b@test's, so nothing b@test is answered moves.
      expect((await keeps(of.diary, asB)).length).toBe(own.diary);
      expect(await answers()).toEqual(wanted);
      // a@test holds the rule's key and their own, so reads 90 more of March: past what it may read.
      expect(await size(kept(of.march, fx.asA, 62, 62))).toBeNull();
      expect(await size(kept(of.march, fx.asA, 152, 152))).toBe(152);
    } finally {
      await fx.admin.execute(sql`
        delete from chunks c using memories m
         where c.owner_id = m.id and m.workspace_id = ${fx.kenso}
           and starts_with(m.dedupe_key, 'hidden-')`);
      await fx.admin.execute(sql`
        delete from memories m
         where m.workspace_id = ${fx.kenso} and starts_with(m.dedupe_key, 'hidden-')`);
      await fx.admin.execute(sql`delete from access_rules where id = ${rule?.id}`);
    }
  });

  it('reads no memory of a kind the caller has more of than it may name: the counts say so', async () => {
    const decisions = filters(['memory'], null, null, {}, { memoryKinds: ['decision'] });
    /** The answer for b@test, who may read 35 decisions, and how many rows of memories it took. */
    const read = (most: number) =>
      withPrincipal(fx.ctx.db, asB, async (tx: Tx) => {
        const rows = async () => {
          const [row] = await tx.execute<{ n: number }>(sql`
            select sum(pg_stat_get_xact_tuples_returned(i))::int + pg_stat_get_xact_tuples_fetched('memories'::regclass)::int as n
              from (select 'memories'::regclass as i union all
                    select indexrelid from pg_index where indrelid = 'memories'::regclass) of`);
          return row?.n ?? 0;
        };
        const before = await rows();
        const [row] = await tx.execute<{ ids: string[] | null }>(sql`
          select chunks_kept(${most}, 40000, '{memory}', '{}', '{}', false, null, null,
                             ${texts(decisions.values.memoryKinds)}) as ids`);
        return { ids: row?.ids?.length ?? null, rows: (await rows()) - before };
      });
    expect(await read(34)).toEqual({ ids: null, rows: 0 });
    const all = await read(35);
    expect(all.ids).toBe(35);
    expect(all.rows).toBeGreaterThan(0);
  });

  it("adds up a folder's count rows whole: memories that came and went turn no answer into null", async () => {
    const diary = filters(['memory'], 'diary', null);
    const own = (await keeps(diary, asB)).length;
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${fx.a}, 'gone-' || i
        from nodes f, generate_series(1, 40) i
       where f.workspace_id = ${fx.kenso} and f.path = 'diary'`);
    await fx.admin.execute(sql`
      delete from memories where workspace_id = ${fx.kenso} and starts_with(dedupe_key, 'gone-')`);
    // Until the fold, memory_counts holds a row that adds the 40 and one that takes them away.
    const [rows] = await fx.admin.execute<{ added: number; taken: number }>(sql`
      select (count(*) filter (where c.count > 0))::int as added,
             (count(*) filter (where c.count < 0))::int as taken
        from memory_counts c join nodes f on f.id = c.folder_node_id
       where f.workspace_id = ${fx.kenso} and f.path = 'diary'`);
    expect(rows?.taken).toBeGreaterThan(0);
    expect(rows?.added).toBeGreaterThan(0);
    expect(await kept(diary, asB, own)).toHaveLength(own);
    expect(await kept(diary, asB, own - 1)).toBeNull();
  });

  // DEV-38919: it asked memory_counts for each node the caller reads, 3,149 pages here.
  it('reads the count rows once, however many files the caller reads', async () => {
    const { pages } = await withPrincipal(fx.ctx.db, fx.asA, (tx: Tx) =>
      costOf(
        tx,
        "select chunks_kept(10000, 40000, '{memory}', '{}', '{}', false, null, null, '{}')",
        'memory_counts',
      ),
    );
    expect(pages).toBeGreaterThan(0);
    expect(pages).toBeLessThan(100);
  });

  it('answers null for more chunks than asked for, and for a range or a kind of more memories than it may read', async () => {
    const march = filters(['memory'], null, null, {}, MARCH);
    expect(await kept(march, fx.asA, 62)).toHaveLength(62);
    expect(await kept(march, fx.asA, 61)).toBeNull();
    expect(await kept(march, fx.asA, 62, 62)).toHaveLength(62);
    expect(await kept(march, fx.asA, 62, 61)).toBeNull();
    // The narrower of the two decides: 36 decisions, 62 memories of the range, 21 that are both.
    const both = filters(['memory'], null, null, {}, MARCH_DECISIONS);
    expect(await kept(both, fx.asA, 21, 36)).toHaveLength(21);
    expect(await kept(both, fx.asA, 21, 35)).toBeNull();
    // Once the server has built the index of both at once, it reads the 21 alone.
    await fx.admin.execute(
      sql`create index memories_kind_valid_from_idx on memories (workspace_id, kind, valid_from)`,
    );
    try {
      expect(await kept(both, fx.asA, 21, 21)).toHaveLength(21);
      expect(await kept(both, fx.asA, 21, 20)).toBeNull();
      expect(await kept(march, fx.asA, 62, 61)).toBeNull();
    } finally {
      await fx.admin.execute(sql`drop index memories_kind_valid_from_idx`);
    }
    const mixed = filters(ALL, 'mixed', null);
    expect(await kept(mixed, fx.asA, 240)).toHaveLength(240);
    expect(await kept(mixed, fx.asA, 239)).toBeNull();
    // Files are counted beside the memories of a range, and in a folder alone.
    expect(await kept(filters(ALL, null, null, {}, MARCH), fx.asA, 3_000)).toBeNull();
  });
});

// DEV-38919: whether the caller's places hold more open memories than a bound. chunks_kept_more goes through
// the count rows and looks each one's folder up in the caller's sorted list. Until then a statement went
// through the list and looked each node up in the counts. Here both, and chunks_kept itself, answer the same
// random questions, and the rows the test wrote say what is right. The workspace holds count rows and no
// memory, so chunks_kept is null when the counts say "more", and an empty list when they do not.
describe('chunks_kept_more', () => {
  const LIVE = ['unreviewed', 'accepted'];
  const STATUSES = [...LIVE, 'rejected', 'retired', 'archived'];
  const KINDS = ['fact', 'decision', 'preference', 'procedure'];
  type Folder = { id: string; path: string; closed: boolean };
  type Place = { folder: string | null; owner: string | null };
  type Row = Place & { status: string; kind: string; count: number };
  type Reader = { id: string; may: (folder: Folder) => boolean };
  let ws: string;
  let elsewhere: string;
  let readers: Reader[];
  const id = async (query: SQL) => (await fx.admin.execute<{ id: string }>(query))[0]?.id as string;

  beforeAll(async () => {
    const space = (slug: string) =>
      id(sql`insert into workspaces (organization_id, name, slug)
             select organization_id, ${slug}, ${slug} from workspaces where id = ${fx.kenso} returning id`);
    ws = await space('counted');
    elsewhere = await space('elsewhere');
    const person = async (name: string, role: string | null, may: Reader['may']) => {
      const made = await id(sql`
        insert into principals (kind, display_name, email) values ('user', ${name}, ${name}) returning id`);
      if (role) {
        await fx.admin.execute(sql`
          insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${made}, ${role})`);
      }
      return { id: made, may };
    };
    readers = [
      await person('all@test', 'admin', () => true),
      await person('open@test', 'editor', (folder) => !folder.closed),
      await person('own@test', null, () => false), // but for memories of their own with no folder
      await person('nothing@test', null, () => false),
    ];
    // The statement chunks_kept ran before DEV-38919, word for word, and the values it was given.
    await fx.admin.execute(
      sql.raw(`
      create function kept_more_before(v_ws uuid, v_nodes uuid[], v_own boolean, v_me uuid,
        p_memory_kinds text[], p_archived boolean, p_bound integer) returns boolean
      language plpgsql stable as $before$
      declare
        v_many boolean;
        c_more constant text := $c$
    select exists (
      select 1 from (
        select sum(c.count) over (rows between unbounded preceding and current row) as so_far
          from (select c.count from unnest($5) as n(id)
                 cross join lateral (
                   select coalesce(sum(c.count), 0) as count from memory_counts c
                    where c.workspace_id = $1 and c.folder_node_id = n.id %1$s) c
                union all
                select coalesce(sum(c.count), 0) from memory_counts c
                 where $6 and c.workspace_id = $1 and c.folder_node_id is null
                   and c.owner_principal_id = $7 %1$s) c) s
       where s.so_far > $11)$c$;
        c_of_kind constant text := $c$
    and c.kind = any ($4)
    and (c.status in ('unreviewed', 'accepted') or ($8 and c.status = 'archived'))$c$;
      begin
        execute format(c_more, case when p_memory_kinds is null then '' else c_of_kind end) into v_many
          using v_ws, null::timestamptz, null::timestamptz, p_memory_kinds, v_nodes, v_own, v_me, p_archived,
                0, '{}'::uuid[], p_bound;
        return v_many;
      end $before$`),
    );
  });
  const clear = async () => {
    await fx.admin.execute(
      sql`delete from memory_counts where workspace_id in (${ws}, ${elsewhere})`,
    );
    await fx.admin.execute(sql`delete from nodes where workspace_id = ${ws}`);
  };
  afterAll(async () => {
    await clear();
    await fx.admin.execute(sql`drop function kept_more_before`);
  });

  /** Folders made by one statement. Their ids are in no order of the paths, and the same in every run. */
  const make = async (paths: string[]): Promise<Folder[]> => {
    const made = await fx.admin.execute<{ id: string; path: string }>(sql`
      insert into nodes (id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      select md5(p.path)::uuid, ${ws}, p.above, 'folder', split_part(p.path, '/', -1), p.path,
             array_remove(array[p.above], null), ${fx.a}, 'workspace', p.access, 'inherit'
        from (select path, case when path like '%/%' then md5(split_part(path, '/', 1))::uuid end as above,
                     case when path in ('f0', 'f5', 'f10') then 'restricted' else 'open' end as access
                from unnest(${texts(paths)}) path) p
      returning id, path`);
    return [...made].map((folder) => ({ ...folder, closed: /^f(0|5|10)\b/.test(folder.path) }));
  };
  /** Count rows of these places: some keys folded into one row, some of a row that adds and one that takes away. */
  const count = async (random: () => number, places: Place[]) => {
    const rows: Row[] = [];
    for (const place of places) {
      if (place.folder && random() < 0.3) continue; // a folder with no memories
      for (const status of STATUSES) {
        for (const kind of KINDS) {
          if (random() < 0.7) continue;
          const left = random() < 0.2 ? 0 : 1 + Math.floor(random() * 40);
          const went = random() < 0.4 ? 1 + Math.floor(random() * 90) : 0;
          for (const part of random() < 0.5 ? [left + went, -went] : [-went, left + went]) {
            if (part !== 0) rows.push({ ...place, status, kind, count: part });
          }
        }
      }
    }
    // The same places in another workspace's rows, which nothing makes: its id alone keeps them out.
    await fx.admin.execute(sql`
      insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
      select w.id, r.folder, r.owner, r.status, r.kind, r.count + w.more
        from (values (${ws}::uuid, 0), (${elsewhere}::uuid, 500)) as w(id, more),
             jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
               as r(folder uuid, owner uuid, status text, kind text, count integer)`);
    return rows;
  };

  /** A random question of this reader, asked at the exact sum of what they hold, one below and one above. */
  const question = (random: () => number, reader: Reader, folders: Folder[], rows: Row[]) => {
    const some = <T>(of: T[], chance: number) => of.filter(() => random() < chance);
    const paths = (most: number) =>
      random() < 0.5
        ? []
        : Array.from({ length: 1 + Math.floor(random() * most) }, () => {
            const { path } = oneOf(random, folders);
            return random() < 0.7 ? (path.split('/')[0] as string) : path;
          });
    const [under, scope, archived] = [paths(1), paths(4), random() < 0.5];
    const kinds = random() < 0.5 ? some(KINDS, 0.5) : [];
    const within = ({ path }: Folder, of: string) => path === of || path.startsWith(`${of}/`);
    const nodes = folders
      .filter(reader.may)
      .filter((folder) => under.every((of) => within(folder, of)))
      .filter((folder) => scope.length === 0 || scope.some((of) => within(folder, of)))
      .map((folder) => folder.id)
      .sort();
    const statuses = archived ? [...LIVE, 'archived'] : LIVE;
    const held = rows
      .filter(({ folder, owner }) =>
        folder ? nodes.includes(folder) : under.length === 0 && owner === reader.id,
      )
      .filter((r) => kinds.length === 0 || (kinds.includes(r.kind) && statuses.includes(r.status)))
      .reduce((sum, row) => sum + row.count, 0);
    return [held - 1, held, held + 1].map((bound) => ({
      ...{ under, scope, kinds, archived, nodes, bound, held },
      more: held > bound,
    }));
  };

  /**
   * The answers that are not what the rows say, of `each` questions for each reader and each way the list
   * comes: worked out, then kept, with 10 folders in it that were made since, and with 40 more
   * (442-readable-new-nodes.sql: it puts up to 24 in their places, and sorts the list for more).
   */
  const wrong = async (each: number) => {
    const random = numbers(38919);
    const found: string[] = [];
    const asked = { questions: 0, ofSome: 0, ofSomeInPaths: 0 };
    await clear();
    const top = Array.from({ length: 12 }, (_, i) => `f${i}`);
    const folders = await make(top);
    const own = [...readers.slice(0, 3).map((reader) => reader.id), fx.a];
    const rows = await count(random, [
      ...folders.map((folder) => ({ folder: folder.id, owner: null })),
      ...own.map((owner) => ({ folder: null, owner })),
    ]);
    for (const paths of [
      top.flatMap((path) => [`${path}/a`, `${path}/b`, `${path}/c`]),
      Array.from({ length: 10 }, (_, i) => `f${i}/new`),
      Array.from({ length: 40 }, (_, i) => `f${i % 12}/newer${i}`),
    ]) {
      const made = await make(paths);
      folders.push(...made);
      rows.push(
        ...(await count(
          random,
          made.map((folder) => ({ folder: folder.id, owner: null })),
        )),
      );
      for (const reader of readers) {
        const of = Array.from({ length: each }, () => question(random, reader, folders, rows));
        const cases = of.flat();
        const list = sql`rows from (jsonb_to_recordset(${JSON.stringify(cases)}::jsonb)
          as (under text[], scope text[], kinds text[], archived boolean, nodes uuid[], bound integer))
          with ordinality as q(under, scope, kinds, archived, nodes, bound, nth)`;
        const given = sql`${ws}, q.nodes, cardinality(q.under) = 0, ${reader.id}, nullif(q.kinds, '{}'),
          q.archived, q.bound`;
        const steps = await fx.admin.execute<{ before: boolean; now: boolean }>(sql`
          select kept_more_before(${given}) as before, chunks_kept_more(${given}) as now
            from ${list} order by q.nth`);
        const caller = { ...fx.asA, workspaceId: ws, principalId: reader.id, actsAs: reader.id };
        const whole = await withPrincipal(fx.ctx.db, caller, (tx: Tx) =>
          tx.execute<{ more: boolean }>(sql`
            select chunks_kept(q.bound, 1000000, '{memory}', q.under, q.scope, q.archived, null, null, q.kinds)
                     is null as more
              from ${list} order by q.nth`),
        );
        for (const [i, { nodes, more, ...rest }] of cases.entries()) {
          const said = { ...steps[i], whole: whole[i]?.more };
          for (const [who, answer] of Object.entries(said)) {
            if (answer !== more) found.push(`${who}: ${answer}, ${JSON.stringify(rest)}`);
          }
        }
        asked.questions += of.length;
        asked.ofSome += of.filter(([q]) => q?.held).length;
        asked.ofSomeInPaths += of.filter(
          ([q]) => q?.held && q.under.length + q.scope.length,
        ).length;
      }
    }
    return { asked, found };
  };

  it('answers as the statement before it and as the rows do, at the exact sum, one below and one above', async () => {
    const { asked, found } = await wrong(40);
    expect(found).toEqual([]);
    expect(asked.questions).toBe(480);
    expect(asked.ofSome).toBeGreaterThan(200);
    expect(asked.ofSomeInPaths).toBeGreaterThan(80);
  });

  // The helper broken in each way that would count wrong, and each way chunks_kept comes by its list broken
  // so that it is out of order, one at a time: the questions above find it.
  it.each([
    [
      'counts a folder the caller may not read',
      'chunks_kept_more',
      '(select p_nodes)[width_bucket(c.folder_node_id, (select p_nodes))] = c.folder_node_id',
      'c.folder_node_id is not null',
    ],
    ['counts another workspace', 'chunks_kept_more', 'c.workspace_id = p_ws', 'true'],
    ['leaves out what has no folder', 'chunks_kept_more', 'where p_own and', 'where false and'],
    ['counts every kind', 'chunks_kept_more', 'c.kind = any (p_kinds)', 'true'],
    ['takes the bound for more', 'chunks_kept_more', 'so_far > p_bound', 'so_far >= p_bound'],
    ['has the list under a path backwards', 'chunks_kept', 'order by n.id)', 'order by n.id desc)'],
    ['has a new list backwards', 'readable_node_ids_now', 'order by n.id)', 'order by n.id desc)'],
    [
      'has a few new folders at the end of a kept list',
      'readable_with_new',
      'foreach v_id in array v_add loop',
      'return p_ids || v_add; foreach v_id in array v_add loop',
    ],
    ['has many at the end of a kept list', 'readable_with_new', 'order by 1)', ')'],
  ])('finds it when it %s', async (_, name, from, to) => {
    const is = (
      await fx.admin.execute<{ is: string }>(sql`select pg_get_functiondef(${name}::regproc) as is`)
    )[0]?.is as string;
    expect(is).toContain(from);
    await fx.admin.execute(sql.raw(is.replaceAll(from, to)));
    try {
      const { found } = await wrong(10);
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter((line) => line.startsWith('before'))).toEqual([]);
    } finally {
      await fx.admin.execute(sql.raw(is));
    }
  });
});

// DEV-33138: exactly() counted the vectors in chunk_embeddings, whose policy tests no access keys. One
// memory more that a rule hides, or that waits for its decision, took a folder of as many vectors as the
// walk visits from every vector ranked to a walk, and the ten results of somebody the rule shuts out
// changed. Now it counts the vectors whose chunk the caller reads.
describe('the count that chooses between every vector ranked and a walk', () => {
  // A member who holds no key but their own.
  let asC: Caller;
  let rule: string;
  const NOBODY = '00000000-0000-0000-0000-000000000000';
  /**
   * One memory with these keys and its chunk, nearer to the query than any other, in `path` of `ws`,
   * or with no folder and a@test's own.
   */
  const keyed = async (key: string, ws: string, path: string | null) => {
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            valid_from, author_principal_id, dedupe_key, access_keys)
      select ${ws}, ${path ? sql`(select id from nodes where workspace_id = ${ws} and path = ${path})` : sql`null::uuid`},
             ${path ? null : fx.a}, '\\x00'::bytea, 'accepted', now(), ${fx.a},
             'keyed-' || gen_random_uuid(), array[${key}]::uuid[]`);
    await fx.admin.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select m.workspace_id, 'memory', m.id, m.folder_node_id, m.owner_principal_id, 0, '\\x00'::bytea,
             to_tsvector('english', 'x')
        from memories m
       where starts_with(m.dedupe_key, 'keyed-')
         and not exists (select 1 from chunks c where c.owner_id = m.id)`);
    await embed(
      sql`exists (select 1 from memories m where m.id = c.owner_id
                             and starts_with(m.dedupe_key, 'keyed-'))`,
      0.97,
      0.02,
      ws,
    );
  };
  const unkeyed = async () => {
    await fx.admin.execute(sql`
      delete from chunks c using memories m
       where c.owner_id = m.id and starts_with(m.dedupe_key, 'keyed-')`);
    await fx.admin.execute(sql`delete from memories m where starts_with(m.dedupe_key, 'keyed-')`);
  };
  /** How many vectors `where` keeps that `caller` reads through their chunks. */
  const reads = (where: Filter, caller: Caller) =>
    withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
      const [row] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from chunks c
          join chunk_embeddings e on e.chunk_id = c.id and e.model_id = 'fake'
          left join nodes n on n.id = c.node_id
          left join file_versions fv on c.owner_kind = 'file_version' and fv.id = c.owner_id
          left join memories m on c.owner_kind = 'memory' and m.id = c.owner_id
         where ${where}`);
      return row?.n ?? 0;
    });

  beforeAll(async () => {
    const [c] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 'c@test', 'c@test') returning id`);
    const id = c?.id as string;
    for (const ws of [fx.kenso, fx.other]) {
      await fx.admin.execute(
        sql`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${id}, 'editor')`,
      );
    }
    asC = { ...fx.asA, principalId: id, actsAs: id, displayName: 'c@test', email: 'c@test' };
    const [made] = await fx.admin.execute<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[]) returning id`);
    rule = made?.id as string;
    // A folder of exactly as many vectors as the walk visits here.
    await folder('edge', fx.kenso);
    await memories('edge', WALK);
    await embed(sql`n.path = 'edge'`, 0.4, 0.3);
    await fx.admin.execute(sql`analyze nodes, chunks, chunk_embeddings, memories`);
  }, 120_000);
  // The table as it was: what follows builds an index of lists over it, and counts on what lies where.
  afterAll(async () => {
    await unkeyed();
    await fx.admin.execute(sql`delete from access_rules where id = ${rule}`);
    await fx.admin.execute(sql`
      delete from chunks c using nodes n
       where c.node_id = n.id and n.workspace_id = ${fx.kenso} and n.path = 'edge'`);
    await fx.admin.execute(sql`
      delete from memories m using nodes n
       where m.folder_node_id = n.id and n.workspace_id = ${fx.kenso} and n.path = 'edge'`);
    await fx.admin.execute(
      sql`delete from nodes where workspace_id = ${fx.kenso} and path = 'edge'`,
    );
    await fx.admin.execute(sql`analyze nodes, chunks, chunk_embeddings, memories`);
  });

  it('takes the same way for a folder whatever a rule hides there, waits for its decision or is nobody’s', async () => {
    const where = filters(['memory'], 'edge', null);
    expect(await reads(where, asC)).toBe(WALK);
    const before = await search(where, asC);
    expect(before).toEqual({ ids: await bruteForce(sql`n.path = 'edge'`), walks: 0 });
    try {
      // Each nearer to the query than every memory c@test reads: a walk meets them first.
      for (const key of [rule, fx.a, NOBODY]) {
        for (let i = 0; i < 20; i++) await keyed(key, fx.kenso, 'edge');
      }
      expect(await reads(where, asC)).toBe(WALK);
      expect(await search(where, asC)).toEqual(before);
      // a@test holds the rule's key and their own: 40 more than the walk visits, so a@test walks.
      expect(await reads(where, fx.asA)).toBe(WALK + 40);
      expect((await search(where, fx.asA)).walks).toBe(1);
    } finally {
      await unkeyed();
    }
  });

  it('does so for a scope with the caller’s own memories, and for a workspace of few vectors', async () => {
    // a@test in other, where no rule is: a key of nobody's hides a memory from a@test too.
    const inOther = filters(ALL, null, null);
    const own = await reads(inOther, fx.asAInOther);
    const scoped = filters(['memory'], null, null, {}, { scope: ['journal'] });
    const inScope = await reads(scoped, fx.asAInOther);
    const before = {
      workspace: await search(inOther, fx.asAInOther, own),
      scope: await search(scoped, fx.asAInOther, inScope),
    };
    expect(before.workspace.walks).toBe(0);
    expect(before.scope.walks).toBe(0);
    try {
      await keyed(NOBODY, fx.other, 'journal');
      await keyed(NOBODY, fx.other, null); // with no folder: a@test's own place, and a key they lack
      expect(await reads(inOther, fx.asAInOther)).toBe(own);
      expect({
        workspace: await search(inOther, fx.asAInOther, own),
        scope: await search(scoped, fx.asAInOther, inScope),
      }).toEqual(before);
    } finally {
      await unkeyed();
    }
  });
});

describe('a count of more than the walk visits', () => {
  // A folder no other test asks for by files alone, of 3,000: every reader has more than the walk visits.
  const where = () => filters(['file'], 'big', null);
  afterAll(() => {
    vi.useRealTimers();
  });

  it('is not made again for ten minutes, for the same caller and the same filter alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date() });
    const first = await run(where());
    const second = await run(where());
    expect(first.walks).toBe(1);
    expect(second).toEqual({ ...first, statements: first.statements - 1 });

    // Another person, an agent of the first, another filter and another walk each count for themselves.
    const [made] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 'd@test', 'd@test') returning id`);
    const id = made?.id as string;
    await fx.admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`,
    );
    const asD = { ...fx.asA, principalId: id, actsAs: id };
    const agent = { ...fx.asA, principalId: id };
    for (const [caller, filter, walk] of [
      [asD, where(), WALK],
      [agent, where(), WALK],
      [fx.asA, filters(['file'], 'big', 'big'), WALK],
      [fx.asA, where(), WALK + 1],
    ] as const) {
      expect((await run(filter, caller, walk)).statements).toBe(first.statements);
    }

    vi.setSystemTime(Date.now() + 10 * 60_000 - 1_000);
    expect((await run(where())).statements).toBe(first.statements - 1);
    vi.setSystemTime(Date.now() + 1_000);
    expect((await run(where())).statements).toBe(first.statements);
  });

  it('is made every time below that', async () => {
    const small = filters(['file'], 'small', null);
    const first = await run(small);
    expect(first.walks).toBe(0);
    expect(await run(small)).toEqual(first);
  });
});

/** The indexes of lists there may be, each with its operators and the vectors it holds. */
const WHOLE = [[LISTS_INDEX, 'halfvec_ip_ops', 'true']] as const;
const APART = [
  [MEMORY_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is not true'],
  [FILE_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is true'],
] as const;

describe.each([
  ['the lists are there', WHOLE, false],
  // The index of everything beside them, as the release before leaves it: nothing may read it then.
  ['memories and files have lists of their own', [...WHOLE, ...APART], true],
])('a filtered search once %s', (_, indexes, apart) => {
  beforeAll(async () => {
    for (const [name, operators, held] of indexes) {
      await fx.admin.execute(
        sql.raw(`create index ${name} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${operators})
          with (lists = ${apart ? 40 : 10}) where ${held}`),
      );
    }
    await fx.admin.execute(sql`analyze chunk_embeddings`);
  }, 60_000);
  afterAll(async () => {
    for (const [name] of indexes) await fx.admin.execute(sql.raw(`drop index if exists ${name}`));
  });

  /** How often the transaction has walked the lists it should, and those it should not. */
  const scansOf = async (tx: Tx) => {
    const [row] = await tx.execute<{ graph: number; lists: number; unused: number }>(sql`
      select pg_stat_get_xact_numscans('chunk_embeddings_embedding_hnsw_idx'::regclass)::int as graph,
             ${sql.join(
               (apart ? APART : WHOLE).map(
                 ([name]) => sql`pg_stat_get_xact_numscans(${name}::regclass)::int`,
               ),
               sql` + `,
             )} as lists,
             ${apart ? sql`pg_stat_get_xact_numscans(${LISTS_INDEX}::regclass)::int` : sql`0`} as unused`);
    return row ?? { graph: 0, lists: 0, unused: 0 };
  };

  /** Pushes the planner onto the lists: on a table this small it would read every row and sort. */
  const asLarge = sql`select set_config('enable_seqscan', 'off', true),
    set_config('enable_sort', 'off', true), set_config('enable_bitmapscan', 'off', true)`;

  /** nearestScored as on a big table, how often it walked each index, and what a walk gives in its place. */
  const found = (where: Filter, caller: Caller) =>
    withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
      await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(WALK)}, true)`);
      await tx.execute(asLarge);
      const before = await scansOf(tx);
      const known = await reading(tx, where);
      expect(known.apart).toBe(apart);
      const near = await nearestScored(tx, basis(0), 'fake', where, known);
      const after = await scansOf(tx);
      const rows = await tx.execute<{ id: string; distance: number }>(
        listsQuery(basis(0), 'fake', where, known.kept, undefined, apart),
      );
      expect((await scansOf(tx)).unused).toBe(before.unused);
      const walked = rows.map((row) => Number(row.distance)).filter((distance) => distance <= 0.7);
      return {
        ids: near.map((row) => row.id),
        distances: near.map((row) => row.distance),
        walked,
        graph: after.graph - before.graph,
        lists: after.lists - before.lists,
        known,
      };
    });

  it.each(NARROW)(
    'gives the nearest of %s, ranked exactly and by a walk that looks up those alone',
    async (_, kinds, folder, extra) => {
      const where = filters(kinds, folder, null, {}, extra);
      const exact = await found(where, fx.asA);
      expect(exact).toMatchObject({ graph: 0, lists: 0 });
      // Ten lists, or forty of a part, and a walk reads a hundred or more: so it meets every row, and must give as near a row at
      // every place. Not always the same one: it compares the vectors in 16 bits.
      expect(exact.walked).toHaveLength(exact.distances.length);
      const apart = exact.distances.map((distance, at) =>
        Math.abs(distance - (exact.walked[at] as number)),
      );
      expect(Math.max(...apart)).toBeLessThan(0.001);
      const wanted = new Set(await keeps(where, fx.asA));
      expect(exact.ids.length).toBe(Math.min(50, wanted.size));
      expect(exact.ids.every((id) => wanted.has(id))).toBe(true);
    },
  );

  it.each(NARROW)(
    'gives the words half of %s as before there were lists',
    async (_, kinds, folder, extra) => {
      const where = filters(kinds, folder, null, {}, extra);
      const { known } = await found(where, fx.asA);
      expect(known.kept).not.toBeNull();
      const words = (of?: typeof known) =>
        withPrincipal(fx.ctx.db, fx.asA, (tx: Tx) => fullText(tx, 'x', where, undefined, of));
      expect(await words(known)).toEqual(await words());
    },
  );

  it.each([['everything', ['memory'], null, {}] as (typeof NARROW)[number], ...NARROW])(
    'gives recall the nearest of %s up to the farthest it can show, and no other',
    async (_, kinds, folder, extra) => {
      const where = filters(kinds, folder, null, {}, extra);
      const nearest = (farthest?: number) =>
        withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
          await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(WALK)}, true)`);
          await tx.execute(asLarge);
          const known = { ...(await reading(tx, where, true)), kept: null };
          return nearestScored(tx, basis(0), 'fake', where, known, farthest);
        });
      const all = await nearest();
      expect(all.length).toBeGreaterThan(3);
      const upTo = async (farthest: number) => {
        const within = all.filter((near) => near.distance <= farthest);
        const cut = await nearest(farthest);
        expect(cut).toHaveLength(within.length);
        // As near at every place; not always the same row: the lists compare the vectors in 16 bits.
        const apart = cut.map((near, at) => Math.abs(near.distance - (within[at]?.distance ?? 9)));
        expect(Math.max(...apart)).toBeLessThan(0.001);
      };
      await upTo(2);
      await upTo((all[Math.floor(all.length / 4)] as { distance: number }).distance);
      expect(await nearest((all[0] as { distance: number }).distance / 2)).toEqual([]);
    },
  );

  it('gives recall the same beside a crowd an access rule hides, and the nearest three beyond one it may read', async () => {
    const decisions = filters(['memory'], null, null, {}, { memoryKinds: ['decision'] });
    const nearest = () =>
      withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
        await tx.execute(sql`select set_config('hnsw.max_scan_tuples', ${String(WALK)}, true)`);
        await tx.execute(asLarge);
        const known = { ...(await reading(tx, decisions, true)), kept: null };
        return nearestScored(tx, basis(0), 'fake', decisions, known, 0.7);
      });
    const alone = await nearest();
    expect(alone.length).toBeGreaterThan(20);
    // 2,600 of another kind, nearer than every other memory: over the 2,000 look-ups that end a walk.
    await folder('crowd', fx.kenso);
    await memories('crowd', 2_600, { kind: 'opinion' });
    const crowd = sql`folder_node_id = (select id from nodes where workspace_id = ${fx.kenso} and path = 'crowd')`;
    const keyed = (keys: SQL) =>
      fx.admin.execute(sql`update memories set access_keys = ${keys} where ${crowd}`);
    try {
      await keyed(sql`array[gen_random_uuid()]`);
      await embed(sql`n.path = 'crowd'`, 0.985, 0.01);
      expect(await nearest()).toEqual(alone);
      await keyed(sql`null`);
      expect(await nearest()).toEqual(alone.slice(0, 3));
    } finally {
      await fx.admin.execute(
        sql`delete from chunks where owner_id in (select id from memories where ${crowd})`,
      );
      await fx.admin.execute(sql`delete from memories where ${crowd}`);
      await fx.admin.execute(
        sql`delete from nodes where workspace_id = ${fx.kenso} and path = 'crowd'`,
      );
    }
  }, 60_000);

  /** How many rows the walk looked up in chunks for `where`, and the ids it gave. */
  const lookedUp = (where: Filter, most?: number) =>
    withPrincipal(fx.ctx.db, fx.asA, async (tx: Tx) => {
      await reading(tx, where);
      await tx.execute(asLarge);
      const query = listsQuery(basis(0), 'fake', where, null, most, apart);
      const plan = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain (analyze, costs off, timing off, summary off) ${query}`,
      );
      const lines = plan.map((row) => row['QUERY PLAN']);
      // Of two kinds both lists, the nearer row of either each time: so no more rows are looked up.
      const both = apart && where.values.kinds.length > 1;
      const walked = lines.flatMap(
        (line) => /Index Scan using (\S+_lists_idx)/.exec(line)?.[1] ?? [],
      );
      expect(walked).toEqual(
        apart ? [MEMORY_LISTS_INDEX, ...(both ? [FILE_LISTS_INDEX] : [])] : [LISTS_INDEX],
      );
      expect(lines.some((line) => line.includes('Merge Append'))).toBe(both);
      const loops = lines
        .filter((line) => /Scan using chunks_\w+ on chunks c/.test(line))
        .map((line) => Number(/loops=(\d+)/.exec(line)?.[1] ?? 0)); // a part with no row looks none up
      // Each part looks its own chunks up, before the two are merged: a chunk the caller may not read is not merged.
      expect(loops).toHaveLength(both ? 2 : 1);
      const rows = await tx.execute<{ id: string }>(query);
      return { loops: loops.reduce((sum, of) => sum + of, 0), ids: rows.map((row) => row.id) };
    });

  it('ranks what the filter keeps exactly when the walk met fewer than 50, known before or not', async () => {
    // One list of the ten, as 200 of 2,958 at 2.2 million: what a reader of the middle size may read
    // lies in others too, and came back as 28 to 32 of 47 hits.
    const all = { ...LISTS_WALK };
    Object.assign(LISTS_WALK, { probes: 1, maxProbes: 1 });
    try {
      for (const where of [
        filters(['memory'], null, null, {}, { memoryKinds: ['decision'] }),
        filters(['memory'], null, null, {}, MARCH),
        filters(ALL, 'mixed', null),
      ]) {
        const wanted = Math.min(50, (await keeps(where, fx.asA)).length);
        const { walks, short, counted, ranked } = await withPrincipal(
          fx.ctx.db,
          fx.asA,
          async (tx: Tx) => {
            await tx.execute(sql`select set_config('hnsw.max_scan_tuples', '600', true)`);
            await tx.execute(asLarge);
            const known = await reading(tx, where);
            const ids = known.kept as string[];
            const list = await tx.execute(
              listsQuery(basis(0), 'fake', where, ids, undefined, apart),
            );
            const scans = async () => (await scansOf(tx)).lists;
            const before = await scans();
            // Not known, and known to be more than are ranked with no walk (5,000): each id many times.
            const many = Array.from({ length: 5_001 }, (_, i) => ids[i % ids.length] as string);
            const counted = await nearestScored(tx, basis(0), 'fake', where, {
              ...known,
              kept: null,
            });
            const ranked = await nearestScored(tx, basis(0), 'fake', where, {
              ...known,
              kept: many,
            });
            return { walks: (await scans()) - before, short: list.length, counted, ranked };
          },
        );
        expect(short).toBeLessThan(wanted);
        // Each of the two searches once; of two kinds both lists, and both again for more of them.
        expect(walks).toBe(apart && where.values.kinds.length > 1 ? 8 : 2);
        expect(counted).toHaveLength(wanted);
        expect(ranked).toEqual(counted);
      }
    } finally {
      Object.assign(LISTS_WALK, all);
    }
  }, 60_000);

  it('stops after the rows it may look up, however few pass, and gives the ones that did', async () => {
    // 36 decisions among 480 memories: the walk drops the files unread, and looks up the memories.
    const decisions = filters(['memory'], null, null, {}, { memoryKinds: ['decision'] });
    const all = await lookedUp(decisions);
    expect(all.ids).toHaveLength(36);
    const cut = await lookedUp(decisions, 100);
    expect(cut.loops).toBe(100);
    expect(cut.ids.length).toBeGreaterThan(0);
    expect(cut.ids).toEqual(all.ids.slice(0, cut.ids.length));
  });

  it('looks up no row outside the folder, the scope or the kinds asked for', async () => {
    for (const where of [
      filters(ALL, 'small', null),
      filters(ALL, null, 'small/'),
      filters(ALL, 'mixed', null, {}, { scope: ['mixed', 'big'] }),
      filters(['memory'], null, null, {}, { scope: ['diary'] }),
      filters(['memory'], null, null),
    ]) {
      const { loops, ids } = await lookedUp(where);
      expect(ids).toHaveLength(50);
      expect(loops).toBeLessThanOrEqual(51); // the 50 that pass, and the one that ends the walk
    }
  });
});
