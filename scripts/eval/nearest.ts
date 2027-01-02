// How close a walk of the HNSW index comes to an exact ranking, and what it costs.
// Loads invented memories embedded by a real model into a new database at each size, ranks every
// query exactly as two readers, one who may read everything and one who may read a tenth, then walks
// the index with each setting and prints what the walk found of the nearest 1, 10 and 50 and how
// long the walk took, one at a time and ten at once. The text is recall.ts's filler and more of the
// same kind: random vectors would tell nothing, since all their distances are alike. Needs a local
// Postgres (DATABASE_URL, or the test one: README "Check it"), and drops each database after. Never
// point it at a server people use.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { loadEnv, rolePasswords } from '../../packages/core/src/index.ts';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  withPrincipal,
} from '../../packages/db/src/index.ts';
import { createTestDatabase, testServerUrl } from '../../packages/db/src/testing.ts';
// The root has no packages of its own: drizzle as the domain package has it.
import { type SQL, sql } from '../../packages/domain/node_modules/drizzle-orm/index.js';
import { bootstrap } from '../../packages/domain/src/bootstrap.ts';
import { LocalKeyStore } from '../../packages/domain/src/index.ts';
import {
  filters,
  JOINS,
  LISTS_INDEX,
  listsQuery,
  MEMORY_LISTS_INDEX,
  nearestScored,
  WALK_BEFORE,
  WALK_SETTINGS,
  type WalkSettings,
  walkQuery,
} from '../../packages/domain/src/search/query.ts';
import {
  fillerImports,
  fillerMemories,
  MEMORIES,
  PROMPTS,
  type Prompt,
  readLines,
  remoteEmbedder,
  type TeamMemory,
  vectorCache,
} from './recall.ts';

/** The eval's crowd (20,000 filler memories, 2,000 notes and the team), then two larger sizes. */
const SIZES = [22_278, 100_000, 300_000];
/** New memories asked about, as the loop asks whether one is already known: none is in a crowd. */
const NEW_MEMORIES = 300;
const FOLDERS = 100;
/** One memory in TENTH is in a shared folder, which both readers read; the rest are the first's own. */
const TENTH = 10;
const LANES = 10;
/** Connections that load rows and rank exactly, before anything is timed. */
const WORK_LANES = 6;
/** The embedding endpoint used here takes three requests at once. */
const EMBED_LANES = 3;
const BATCH = 1_000;
const NEAREST = [1, 10, 50] as const;

/**
 * A way to walk: hnsw.ef_search and the rows read before the exact ranking (WalkSettings),
 * hnsw.max_scan_tuples, the iterative scan's order, and for an ivfflat index the lists it reads
 * (ivfflat.probes) and the most it goes on to when too few rows pass (ivfflat.max_probes).
 */
type Setting = WalkSettings & {
  name: string;
  maxScanTuples: number;
  strict: boolean;
  probes: number;
  maxProbes: number;
};

const setting = (name: string, walk: Partial<Setting>): Setting => ({
  ...WALK_BEFORE,
  maxScanTuples: 20_000,
  strict: false,
  probes: 1,
  maxProbes: 32_768,
  ...walk,
  name,
});

/** The walk as nearestScored makes it, whatever that is now. */
const AS_SHIPPED = 'search';

/** What the walk looks like before this change, and the settings tried against it. */
const SETTINGS: Setting[] = [
  setting('before (ef_search 40, read 50)', {}),
  setting('ef_search 100', { efSearch: 100 }),
  setting('ef_search 200', { efSearch: 200 }),
  setting('ef_search 400', { efSearch: 400 }),
  setting('read 200', { read: 200 }),
  setting('read 500', { read: 500 }),
  setting('ef_search 100, read 100', { efSearch: 100, read: 100 }),
  setting('ef_search 200, read 200', { efSearch: 200, read: 200 }),
  setting('max_scan_tuples 100,000', { maxScanTuples: 100_000 }),
  setting('strict order', { strict: true }),
  setting(AS_SHIPPED, {}),
];

type Near = { id: string; distance: number };
type Reader = { name: string; caller: Caller; tenth: boolean };
type QuerySet = { name: string; vectors: number[][] };
type Row = {
  vectors: number;
  reader: string;
  setting: string;
  queries: string;
  nearest: number;
  of10: number;
  of50: number;
  p50: number;
  p95: number;
  p50Ten: number;
  p95Ten: number;
};

const quantile = (times: number[], q: number) => {
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};

/** The eval's team, its filler and its notes, in that proportion, `size` memories in all. */
function corpus(team: TeamMemory[], size: number): TeamMemory[] {
  const filler = Math.round((size - team.length) / 1.1);
  return [...team, ...fillerMemories(filler), ...fillerImports(Math.round(filler * 0.1))];
}

const literal = (vector: number[]) => `[${vector.map((x) => x.toPrecision(7)).join(',')}]`;

/**
 * An index to measure, for --index: "hnsw/m=32/ef_construction=128", "ivfflat/lists=1000", either
 * with "bits/" before it, over the sign of each number (binary_quantize), whose walk is ranked again
 * by the real distance. "memories/ivfflat/lists=1000": the lists of memories alone (MEMORY_LISTS_INDEX).
 * `memory` is maintenance_work_mem for the build.
 */
type Index = {
  name: string;
  using: string;
  bits: boolean;
  apart: boolean;
  options: string;
  memory: string;
};
/** As 46-vector-index.sql builds it. */
const LIVE_INDEX = 'hnsw/m=16/ef_construction=64';
const HNSW_INDEX = 'chunk_embeddings_embedding_hnsw_idx';
/** The index a kind is built as: the lists beside the graph, as on a server that has both. */
const nameOf = (index: Index) =>
  index.bits
    ? 'chunk_embeddings_bits_idx'
    : index.using === 'hnsw'
      ? HNSW_INDEX
      : index.apart
        ? MEMORY_LISTS_INDEX
        : LISTS_INDEX;

function parseIndex(name: string, memory: string): Index {
  const parts = name.split('/');
  const bits = parts[0] === 'bits';
  const apart = parts[0] === 'memories';
  const [using, ...options] = bits || apart ? parts.slice(1) : parts;
  if (using !== 'ivfflat' && (using !== 'hnsw' || apart)) throw new Error(`Unknown index ${name}`);
  for (const option of options) {
    if (!/^(m|ef_construction|lists)=\d+$/.test(option))
      throw new Error(`Unknown option ${option}`);
  }
  if (!/^\d+(MB|GB)$/.test(memory)) throw new Error(`Unknown size ${memory}`);
  return { name, using, bits, apart, options: options.join(', '), memory };
}

/** A loaded database that --keep leaves and --use measures again: no address and no password. */
type Kept = {
  name: string;
  size: number;
  modelId: string;
  readers: Reader[];
  truths: Record<string, Near[][]>;
  /** The index that is there, as --index names it. */
  index?: string;
};
/** The admin's and the app's connection to a database of the test server. */
type Target = { url: string; appUrl: string };

function targetOf(name: string): Target {
  const as = (user?: string, password?: string) => {
    const url = new URL(testServerUrl());
    url.pathname = `/${name}`;
    if (user && password) {
      url.username = user;
      url.password = password;
    }
    return url.href;
  };
  const passwords = rolePasswords([testServerUrl()]);
  return { url: as(), appUrl: as('onebrain_app', passwords.ONEBRAIN_APP_DB_PASSWORD) };
}

/** `work` on every item, WORK_LANES at a time. */
async function inLanes<T>(items: T[], work: (item: T, index: number) => Promise<void>) {
  const queue = items.map((item, index) => ({ item, index }));
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await work(next.item, next.index);
  };
  await Promise.all(Array.from({ length: WORK_LANES }, lane));
}

/**
 * A workspace of `memories`, each with one chunk and its vector, written with set-based SQL: one in
 * TENTH in one of FOLDERS shared folders, the rest the first reader's own, with no folder. With no
 * HNSW index: buildIndex builds it once over all of them.
 */
async function load(
  database: Target,
  db: Db,
  keys: LocalKeyStore,
  memories: TeamMemory[],
  vectorOf: (text: string) => Promise<number[]>,
  modelId: string,
): Promise<Reader[]> {
  const { workspaceId, ownerPrincipalId } = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Dovetarn',
    ownerEmail: 'ilse@dovetarn.test',
    workspace: 'dovetarn',
  });
  if (!workspaceId) throw new Error('bootstrap made no workspace');
  const admin = db.$client;
  const [other] = await admin<{ id: string }[]>`
    insert into principals (kind, display_name, email)
    values ('user', 'Priya Oldacre', 'priya@dovetarn.test') returning id`;
  if (!other) throw new Error('The second reader was not made');
  await admin`insert into workspace_members (workspace_id, principal_id, role)
              values (${workspaceId}, ${other.id}, 'editor')`;
  const folders = await admin<{ id: string }[]>`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    select ${workspaceId}, null, 'folder', 'f' || i, 'f' || i, '{}'::uuid[], ${ownerPrincipalId},
           'workspace', 'open', 'inherit'
      from generate_series(1, ${FOLDERS}) i
    returning id`;
  await admin.unsafe(`drop index ${HNSW_INDEX}`);
  const starts = Array.from({ length: Math.ceil(memories.length / BATCH) }, (_, i) => i * BATCH);
  await inLanes(starts, async (at) => {
    const batch = memories.slice(at, at + BATCH);
    const ids = batch.map(() => randomUUID());
    const shared = batch.map((_, i) => (at + i) % TENTH === 0);
    const folder = shared.map((yes, i) => (yes ? (folders[(at + i) % FOLDERS]?.id ?? null) : null));
    const owner = shared.map((yes) => (yes ? null : ownerPrincipalId));
    const vectors: string[] = [];
    for (const memory of batch) vectors.push(literal(await vectorOf(memory.text)));
    await admin.begin(async (tx) => {
      await tx`
        insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                              author_principal_id, dedupe_key, kind, source_tier)
        select m.id, ${workspaceId}, m.folder, m.owner, '\\x00'::bytea, 'accepted',
               ${ownerPrincipalId}, m.id::text, 'fact', 4
          from unnest(${ids}::uuid[], ${folder}::uuid[], ${owner}::uuid[]) as m(id, folder, owner)`;
      await tx`
        insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                            ordinal, text_enc, search)
        select gen_random_uuid(), m.workspace_id, 'memory', m.id, m.folder_node_id,
               m.owner_principal_id, 0, '\\x00'::bytea, to_tsvector('english', 'memory')
          from memories m where m.id = any(${ids}::uuid[])`;
      await tx`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id,
                                      embedding)
        select c.workspace_id, c.id, c.node_id, c.owner_principal_id, ${modelId}, v.e::halfvec(1024)
          from unnest(${ids}::uuid[], ${vectors}::text[]) as v(id, e)
          join chunks c on c.owner_kind = 'memory' and c.owner_id = v.id`;
    });
  });
  const callerOf = (principalId: string, email: string, role: Caller['role']): Caller => ({
    principalId,
    kind: 'user',
    displayName: email,
    email,
    workspaceId,
    workspaceSlug: 'dovetarn',
    role,
    ownerPrincipalId: null,
    actsAs: principalId,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'script',
    requestId: randomUUID(),
  });
  return [
    {
      name: 'reads all',
      caller: callerOf(ownerPrincipalId, 'ilse@dovetarn.test', 'admin'),
      tenth: false,
    },
    {
      name: 'reads a tenth',
      caller: callerOf(other.id, 'priya@dovetarn.test', 'editor'),
      tenth: true,
    },
  ];
}

/** The index over every vector, built as `index` says, in place of the one there was. */
async function buildIndex(admin: Db['$client'], index: Index): Promise<void> {
  const started = performance.now();
  const column = index.bits
    ? '(binary_quantize(embedding)::bit(1024)) bit_hamming_ops'
    : index.using === 'hnsw'
      ? 'embedding halfvec_cosine_ops'
      : `(l2_normalize(embedding)::halfvec(1024)) ${index.apart ? 'halfvec_cosine_ops' : 'halfvec_ip_ops'}`;
  const indexName = nameOf(index);
  await admin.begin(async (tx) => {
    await tx.unsafe(`drop index if exists ${indexName}`);
    await tx.unsafe(`set local maintenance_work_mem = '${index.memory}'`);
    await tx.unsafe(`create index ${indexName} on chunk_embeddings
      using ${index.using} (${column}) with (${index.options})
      ${index.apart ? 'where file_chunk is not true' : ''}`);
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  const [size] = await admin<{ size: string }[]>`
    select pg_size_pretty(pg_relation_size(${indexName}::regclass)) as size`;
  console.log(`index ${index.name}: built in ${seconds} s, ${size?.size}`);
  await admin`analyze memories, chunks, chunk_embeddings`;
}

/**
 * The walk of an index over the bits: the `read` nearest vectors by how many signs differ, ranked by
 * the real distance, then each one's chunk looked up nearest first until 50 pass, as exactQuery does.
 * Row-level security drops what the caller may not read from the walk itself.
 */
function bitsQuery(vector: number[], modelId: string, read: number): SQL {
  const asked = sql`${literal(vector)}::halfvec(1024)`;
  return sql`
    with walked as materialized (
      select e.chunk_id as id, e.embedding <=> ${asked} as distance
        from chunk_embeddings e
       where e.model_id = ${modelId} and not e.file_chunk
       order by binary_quantize(e.embedding)::bit(1024) <~> binary_quantize(${asked})
       limit ${sql.raw(String(Math.trunc(read)))})
    select s.id, s.distance
      from (select id, distance from walked where distance <= 2 order by distance, id) s
     cross join lateral (
       select 1 from chunks c ${JOINS}
        where c.id = s.id and ${filters(['memory'], null, null)} offset 0) kept
     order by s.distance, s.id
     limit 50`;
}

const queryOf = (vector: number[], modelId: string, index: Index, walk: Setting) =>
  index.bits
    ? bitsQuery(vector, modelId, walk.read)
    : index.using === 'hnsw'
      ? walkQuery(vector, modelId, filters(['memory'], null, null), walk.read)
      : listsQuery(vector, modelId, filters(['memory'], null, null), null, undefined, index.apart);

/** The nearest 50 a reader may read, every distance computed, as the exact ranking finds them. */
async function exact(
  admin: Db['$client'],
  reader: Reader,
  modelId: string,
  vector: number[],
): Promise<Near[]> {
  const rows = await admin.begin(async (tx) => {
    await tx`set local enable_indexscan = off`;
    return tx<{ id: string; distance: number }[]>`
      select c.id, e.embedding <=> ${literal(vector)}::halfvec(1024) as distance
        from chunk_embeddings e join chunks c on c.id = e.chunk_id
       where e.workspace_id = ${reader.caller.workspaceId} and e.model_id = ${modelId}
         and ${reader.tenth ? tx`c.node_id is not null` : tx`true`}
       order by distance, c.id
       limit 50`;
  });
  return rows.map(({ id, distance }) => ({ id, distance: Number(distance) }));
}

/** One walk as the reader, with the setting, in the transaction a search would make. */
async function walkOnce(
  db: Db,
  reader: Reader,
  modelId: string,
  vector: number[],
  index: Index,
  walk: Setting,
): Promise<{ rows: Near[]; ms: number }> {
  return withPrincipal(db, reader.caller, async (tx) => {
    await tx.execute(configure(walk));
    const started = performance.now();
    const rows = await tx.execute<Near>(queryOf(vector, modelId, index, walk));
    const ms = performance.now() - started;
    return { rows: rows.map(({ id, distance }) => ({ id, distance: Number(distance) })), ms };
  });
}

/** Of the nearest k, how many the walk found: rows as near as the k-th, ties included. */
function found(walked: Near[], truth: Near[], k: number): number {
  const kth = truth[Math.min(k, truth.length) - 1];
  if (!kth) return 0;
  return walked.slice(0, k).filter((row) => row.distance <= kth.distance + 1e-9).length;
}

/** The settings of one walk, for its transaction. */
const configure = (walk: Setting) => sql`
  select set_config('app.readable_per_request', 'on', true),
         set_config('hnsw.iterative_scan', ${walk.strict ? 'strict_order' : 'relaxed_order'}, true),
         set_config('hnsw.ef_search', ${String(walk.efSearch)}, true),
         set_config('hnsw.max_scan_tuples', ${String(walk.maxScanTuples)}, true),
         set_config('ivfflat.iterative_scan', 'relaxed_order', true),
         set_config('ivfflat.probes', ${String(walk.probes)}, true),
         set_config('ivfflat.max_probes', ${String(walk.maxProbes)}, true)`;

/**
 * Whether the walk reads the index with the setting: a larger ef_search raises the index's
 * estimated cost, and a plan that scans and sorts instead would be exact here and seconds long on a
 * large table.
 */
async function readsIndex(
  db: Db,
  reader: Reader,
  modelId: string,
  vector: number[],
  index: Index,
  walk: Setting,
) {
  const plan = await withPrincipal(db, reader.caller, async (tx) => {
    await tx.execute(configure(walk));
    return tx.execute(sql`explain (format json) ${queryOf(vector, modelId, index, walk)}`);
  });
  return JSON.stringify(plan).includes(nameOf(index));
}

/** The exact ranking of every query for every reader: it does not depend on the index. */
async function rankAll(admin: Db['$client'], kept: Kept, sets: QuerySet[]): Promise<void> {
  for (const reader of kept.readers) {
    for (const set of sets) {
      const truth: Near[][] = [];
      await inLanes(set.vectors, async (vector, i) => {
        truth[i] = await exact(admin, reader, kept.modelId, vector);
      });
      kept.truths[`${reader.name} ${set.name}`] = truth;
    }
  }
}

async function measure(
  database: Target,
  { readers, modelId, size, truths }: Kept,
  sets: QuerySet[],
  settings: Setting[],
  index: Index,
): Promise<Row[]> {
  const one = createDb(database.appUrl, { max: 1 });
  const ten = createDb(database.appUrl, { max: LANES });
  const out: Row[] = [];
  try {
    for (const reader of readers) {
      const probe = sets[0]?.vectors[0] as number[];
      for (const walk of settings) {
        if (!(await readsIndex(one, reader, modelId, probe, index, walk))) {
          console.error(
            `  ${size}, ${reader.name}, ${walk.name}: the walk does not read the index`,
          );
        }
      }
      for (const set of sets) {
        const truth = truths[`${reader.name} ${set.name}`] as Near[][];
        for (const walk of settings) {
          const asShipped = walk.name === AS_SHIPPED;
          const run = async (db: Db, vector: number[]) =>
            asShipped
              ? withPrincipal(db, reader.caller, async (tx) => {
                  const started = performance.now();
                  const rows = await nearestScored(
                    tx,
                    vector,
                    modelId,
                    filters(['memory'], null, null),
                  );
                  return { rows, ms: performance.now() - started };
                })
              : walkOnce(db, reader, modelId, vector, index, walk);
          await run(one, set.vectors[0] as number[]); // warm
          const counts = { 1: 0, 10: 0, 50: 0 };
          const times: number[] = [];
          for (const [i, vector] of set.vectors.entries()) {
            const { rows, ms } = await run(one, vector);
            times.push(ms);
            for (const k of NEAREST) counts[k] += found(rows, truth[i] as Near[], k);
          }
          const timesTen: number[] = [];
          const queue = [...set.vectors];
          const lane = async () => {
            for (let vector = queue.shift(); vector; vector = queue.shift()) {
              timesTen.push((await run(ten, vector)).ms);
            }
          };
          await Promise.all(Array.from({ length: LANES }, lane));
          const n = set.vectors.length;
          const row: Row = {
            vectors: size,
            reader: reader.name,
            setting: `${index.name === LIVE_INDEX ? '' : `${index.name}: `}${asShipped ? `nearestScored (${describe(WALK_SETTINGS)})` : walk.name}`,
            queries: set.name,
            nearest: counts[1] / n,
            of10: counts[10] / n,
            of50: counts[50] / n,
            p50: quantile(times, 0.5),
            p95: quantile(times, 0.95),
            p50Ten: quantile(timesTen, 0.5),
            p95Ten: quantile(timesTen, 0.95),
          };
          out.push(row);
          console.log(format(row));
        }
      }
    }
  } finally {
    await closeDb(one);
    await closeDb(ten);
  }
  return out;
}

const describe = (walk: WalkSettings) => `ef_search ${walk.efSearch}, read ${walk.read}`;
const HEADER = [
  '| vectors | reader | setting | queries | nearest found | of the nearest 10 | of the nearest 50 | p50 | p95 | p50, ten at once | p95, ten at once |',
  '|---|---|---|---|---|---|---|---|---|---|---|',
].join('\n');

const format = (r: Row) =>
  `| ${r.vectors.toLocaleString('en-US')} | ${r.reader} | ${r.setting} | ${r.queries} | ${(r.nearest * 100).toFixed(1)}% | ${r.of10.toFixed(1)} | ${r.of50.toFixed(1)} | ${r.p50.toFixed(1)} ms | ${r.p95.toFixed(1)} ms | ${r.p50Ten.toFixed(1)} ms | ${r.p95Ten.toFixed(1)} ms |`;

/** "ef=200/read=200/scan=100000/strict", each part optional, for --settings. */
function parseSetting(text: string): Setting {
  const walk: Partial<Setting> = {};
  for (const part of text.split('/')) {
    const [key, value] = part.split('=');
    if (key === 'ef') walk.efSearch = Number(value);
    else if (key === 'read') walk.read = Number(value);
    else if (key === 'scan') walk.maxScanTuples = Number(value);
    else if (key === 'strict') walk.strict = true;
    else if (key === 'probes') walk.probes = Number(value);
    else if (key === 'max') walk.maxProbes = Number(value);
    else if (key !== 'before' && key !== AS_SHIPPED) throw new Error(`Unknown setting ${part}`);
  }
  return setting(text, walk);
}

const USAGE = `Usage: node scripts/eval/nearest.ts --remote [--sizes 22278,100000,300000] [--index hnsw/m=32/ef_construction=128,...] [--settings ef=200/read=200,...] [--queries prompts] [--build-memory 2GB] [--keep <file> | --use <file> | --drop <file>] [--embed-only] [--json <file>]
--remote        embeds through EMBEDDINGS_REMOTE_URL, _MODEL and _KEY, and keeps the vectors in
                $TMPDIR/onebrain-eval-vectors, as recall.ts does: a second run asks the model nothing
--sizes         memories in each database, the eval's team, filler and notes in its proportion
--index         the indexes to build in turn over the same rows and measure, each hnsw or ivfflat with
                its options, or bits/hnsw, bits/ivfflat over the sign of each number, or
                memories/ivfflat, the lists of memories alone. Without it the usual one,
                ${LIVE_INDEX}; with --use, the one that is there. Never done to a server people use
--settings      the walks to try: "before", "search" (as nearestScored walks now), or parts joined by
                "/": ef=<ef_search>, read=<rows>, scan=<max_scan_tuples>, strict, probes=<lists>, max=<lists>
--queries       "prompts" or "new memories" alone
--build-memory  maintenance_work_mem for the index build: 2GB where the server has the memory, 768MB fits a
                container's /dev/shm of 1 GB
--keep, --use   leaves the one database of --sizes and what the exact ranking found in it, named in
                <file>, and measures it again, so a second index costs its build alone; --drop drops it
--embed-only    embeds what the cache lacks and stops
--json          writes every row to the file`;

/** The database a run loads, with the exact ranking of every query. */
async function prepare(
  target: Target,
  name: string,
  modelId: string,
  crowd: TeamMemory[],
  sets: QuerySet[],
  vectorOf: (text: string) => Promise<number[]>,
): Promise<Kept> {
  const keyDir = mkdtempSync(join(tmpdir(), 'onebrain-nearest-kek-'));
  const db = createDb(target.url, { max: WORK_LANES });
  try {
    const kekFile = join(keyDir, 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'), { mode: 0o600 });
    const started = performance.now();
    const seconds = () => ((performance.now() - started) / 1000).toFixed(0);
    const readers = await load(target, db, new LocalKeyStore(kekFile), crowd, vectorOf, modelId);
    console.error(`  ${crowd.length} loaded after ${seconds()} s`);
    const kept: Kept = { name, size: crowd.length, modelId, readers, truths: {} };
    await rankAll(db.$client, kept, sets);
    console.error(`  ranked exactly after ${seconds()} s`);
    return kept;
  } finally {
    await closeDb(db);
    rmSync(keyDir, { recursive: true, force: true });
  }
}

export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      remote: { type: 'boolean' },
      sizes: { type: 'string' },
      index: { type: 'string' },
      settings: { type: 'string' },
      queries: { type: 'string' },
      'build-memory': { type: 'string' },
      keep: { type: 'string' },
      use: { type: 'string' },
      drop: { type: 'string' },
      'embed-only': { type: 'boolean' },
      json: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.drop) {
    const { name } = JSON.parse(readFileSync(values.drop, 'utf8')) as Kept;
    if (!/^onebrain_test_[0-9a-f]+$/.test(name)) throw new Error(`Not a test database: ${name}`);
    const server = createDb(testServerUrl(), { max: 1 });
    await server.$client.unsafe(`drop database if exists ${name} with (force)`);
    await closeDb(server);
    rmSync(values.drop);
    return 0;
  }
  const sizes = values.sizes ? values.sizes.split(',').map(Number) : SIZES;
  if (values.help || !values.remote || (values.keep && sizes.length !== 1)) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }
  const settings = values.settings ? values.settings.split(',').map(parseSetting) : SETTINGS;
  const memory = values['build-memory'] ?? '768MB';
  const indexes = (values.index ?? (values.use ? '' : LIVE_INDEX)).split(',').filter(Boolean);
  const team = readLines<TeamMemory>(MEMORIES);
  // From past the largest crowd, so every run asks about the same new memories.
  const filler = Math.round((Math.max(...sizes, ...SIZES) - team.length) / 1.1);
  const fresh = fillerMemories(filler + NEW_MEMORIES).slice(filler);
  const prompts = readLines<Prompt>(PROMPTS).map((p) =>
    p.prompt.replace(/\s+/g, ' ').trim().slice(0, 500),
  );
  const embedder = remoteEmbedder(loadEnv(source));
  const cache = vectorCache(embedder);
  if (!values.use) {
    const texts = [...corpus(team, Math.max(...sizes)), ...fresh].map((memory) => memory.text);
    // The endpoint may refuse for a while (its rate limit): what came back is kept, so go on.
    for (let attempt = 1; ; attempt++) {
      try {
        await cache.fill(texts, 'document', EMBED_LANES);
        await cache.fill(prompts, 'query', EMBED_LANES);
        break;
      } catch (error) {
        if (attempt >= 60) throw error;
        await new Promise((done) => setTimeout(done, 30_000));
      }
    }
  }
  if (values['embed-only']) return 0;
  const sets: QuerySet[] = [
    { name: 'prompts', vectors: await Promise.all(prompts.map((p) => cache.embed(p, 'query'))) },
    {
      name: 'new memories',
      vectors: await Promise.all(fresh.map((m) => cache.embed(m.text, 'document'))),
    },
  ];
  const asked = sets.filter((set) => !values.queries || set.name === values.queries);
  const rows: Row[] = [];
  const measureAll = async (target: Target, kept: Kept) => {
    const admin = createDb(target.url, { max: 1 });
    try {
      for (const name of indexes) {
        kept.index = name;
        await buildIndex(admin.$client, parseIndex(name, memory));
        rows.push(...(await measure(target, kept, asked, settings, parseIndex(name, memory))));
      }
      if (indexes.length === 0 && kept.index) {
        rows.push(
          ...(await measure(target, kept, asked, settings, parseIndex(kept.index, memory))),
        );
      }
    } finally {
      await closeDb(admin);
    }
  };
  console.log(HEADER);
  if (values.use) {
    const kept = JSON.parse(readFileSync(values.use, 'utf8')) as Kept;
    await measureAll(targetOf(kept.name), kept);
    writeFileSync(values.use, JSON.stringify(kept), { mode: 0o600 });
  } else {
    for (const size of sizes) {
      const database = await createTestDatabase();
      const name = new URL(database.url).pathname.slice(1);
      let keep = false;
      try {
        const vectorOf = (text: string) => cache.embed(text, 'document');
        const crowd = corpus(team, size);
        const kept = await prepare(database, name, embedder.modelId, crowd, sets, vectorOf);
        await measureAll(database, kept);
        if (values.keep) writeFileSync(values.keep, JSON.stringify(kept), { mode: 0o600 });
        keep = Boolean(values.keep);
      } finally {
        if (!keep) await database.drop();
      }
    }
  }
  if (values.json) writeFileSync(values.json, JSON.stringify(rows, null, 2));
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : 'The measurement failed');
      process.exitCode = 1;
    },
  );
}
