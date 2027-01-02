// Times the reads the web app makes on every page, in a large workspace, for three callers.
// docs/performance.md says how to run it and how to read its table. Not a test and not in CI.
//
//   node apps/api/scripts/perf-reads.ts [--json out.json] [--compare before.json] [--runs 10]
//        [--only <part of a read's name>] [--explain <part of a read's name>]
//        [--keep state.json | --attach state.json | --drop state.json]
//        [--stale] [--never-analyzed] [--writes]
//        [--search-scale] [--search-runs 100] [--busy] [--migrate]
//
// It creates its own database on the local test Postgres (pnpm db:up), loads it, measures, and
// drops it, also when it fails or is stopped. --keep leaves the database and writes where it is,
// --attach measures a kept one again without loading, --drop ends it. --stale stops after the two
// reads it makes before any analyze; --never-analyzed loads a database nothing has analyzed (the
// load otherwise analyzes once, before the first workspace grows). The two writes are timed once
// at the end of a whole run; --writes times them on an attached database too, which they change. It never touches a database it did not create: every one it
// makes carries its mark.
// --search-scale grows the load to 200,000 memories with vectors and times hybrid search (D31): p50
// and p95 over --search-runs; --busy commits a write about every millisecond beside it; --migrate
// runs the migrations again on an attached database.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadEnv, rolePasswords } from '@onebrain/core';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  runMigrations,
  withPrincipal,
} from '@onebrain/db';
import { createTestDatabase, testServerUrl } from '@onebrain/db/testing';
import {
  type Ctx,
  DomainError,
  getFile,
  getLoopActivity,
  getLoopOverview,
  getLoopUsage,
  getMe,
  getSkill,
  LocalKeyStore,
  listAccessHistory,
  listAgents,
  listAllKeys,
  listAudit,
  listGrants,
  listGroups,
  listImprovements,
  listLoopLocks,
  listMembers,
  listMemories,
  listReaders,
  listSkillReleases,
  listSkills,
  listSources,
  listTree,
  listVersions,
  moveNode,
  putFile,
  search,
} from '@onebrain/domain';
import {
  currentDatabase,
  type Landmarks,
  type Loaded,
  load,
  loadSearchScale,
  PERF_MODEL,
  QUERY,
  settle,
} from './perf-load.ts';

const GOAL_MS = 300;
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const OWN_DATABASE = /^onebrain_test_[0-9a-f]{12}$/;
const MARK = 'perf-reads';

type Who = 'admin' | 'member' | 'agent';
type Result = {
  read: string;
  caller: Who | string;
  ms: number | null; // null: refused
  rows: number | null;
  statements: number | null;
  refused?: string;
};
/** The paths one caller's reads use: the agent's are inside its key's prefix. */
type Paths = { top: string; wide: string; file: string } & Landmarks;
type Read = { name: string; run: (caller: Caller, at: Paths) => Promise<number> };

const count = (list: { data: unknown[] }) => list.data.length;

function reads(ctx: Ctx, loaded: Loaded): Read[] {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  return [
    { name: '1 GET /v1/me', run: async (c) => (await getMe(ctx, c)).workspaces.length },
    {
      name: '2 GET tree, a folder with 200 children',
      run: async (c, at) => (await listTree(ctx, c, { path: at.wide })).children.length,
    },
    {
      name: '2 GET tree, the top level',
      run: async (c, at) => (await listTree(ctx, c, { path: at.top })).children.length,
    },
    {
      name: '3 GET tree counts=true, a folder with 200 children',
      run: async (c, at) =>
        (await listTree(ctx, c, { path: at.wide, counts: true })).children.length,
    },
    {
      name: '3 GET tree counts=true, the top level',
      run: async (c, at) =>
        (await listTree(ctx, c, { path: at.top, counts: true })).children.length,
    },
    {
      name: '4 GET tree recursive, kind=file, sort=updated, limit=50',
      run: async (c, at) =>
        (
          await listTree(ctx, c, {
            path: at.top,
            recursive: true,
            kind: 'file',
            sort: 'updated',
            limit: 50,
          })
        ).children.length,
    },
    {
      name: '5 GET tree recursive, kind=folder, first page',
      run: async (c, at) =>
        (await listTree(ctx, c, { path: at.top, recursive: true, kind: 'folder' })).children.length,
    },
    {
      name: '5 GET tree recursive, kind=folder, every page',
      run: async (c, at) => {
        let rows = 0;
        let cursor: string | undefined;
        do {
          const page = await listTree(ctx, c, {
            path: at.top,
            recursive: true,
            kind: 'folder',
            cursor,
          });
          rows += page.children.length;
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return rows;
      },
    },
    {
      name: '6 GET files, one file',
      run: async (c, at) => ((await getFile(ctx, c, { path: at.file })) ? 1 : 0),
    },
    {
      name: '6 GET files/versions',
      run: async (c, at) => count(await listVersions(ctx, c, { path: at.file })),
    },
    {
      name: '7 POST search, mode words, two words',
      run: async (c) => count(await search(ctx, c, { query: QUERY, mode: 'words' })),
    },
    {
      name: '8 GET improvements, status=pending',
      run: async (c) => count(await listImprovements(ctx, c, { status: 'pending' })),
    },
    {
      name: '8 GET improvements, status=all, limit=50',
      run: async (c) => count(await listImprovements(ctx, c, { status: 'all', limit: 50 })),
    },
    { name: '9 GET memories, first page', run: async (c) => count(await listMemories(ctx, c, {})) },
    {
      name: '10 GET readers, a restricted folder',
      run: async (c, at) => count(await listReaders(ctx, c, { path: at.restricted })),
    },
    {
      name: '10 GET grants, a restricted folder',
      run: async (c, at) => count(await listGrants(ctx, c, { path: at.restricted })),
    },
    {
      name: '11 GET access/history, a restricted folder',
      run: async (c, at) => count(await listAccessHistory(ctx, c, { path: at.restricted })),
    },
    { name: '12 GET audit, no filter', run: async (c) => count(await listAudit(ctx, c, {})) },
    {
      name: '12 GET audit, actor and a 7-day window',
      run: async (c) =>
        count(await listAudit(ctx, c, { actor: loaded.activeActor, since: weekAgo })),
    },
    { name: '13 GET loop/overview', run: async (c) => ((await getLoopOverview(ctx, c)) ? 1 : 0) },
    {
      name: '13 GET loop/activity, days=30',
      run: async (c) => count(await getLoopActivity(ctx, c, { days: 30 })),
    },
    {
      name: '13 GET loop/usage, days=30',
      run: async (c) => count(await getLoopUsage(ctx, c, { days: 30 })),
    },
    { name: '13 GET loop/locks', run: async (c) => count(await listLoopLocks(ctx, c)) },
    {
      name: '14 GET members, activity=true',
      run: async (c) => count(await listMembers(ctx, c, { activity: true })),
    },
    { name: '14 GET groups', run: async (c) => count(await listGroups(ctx, c)) },
    { name: '14 GET agents', run: async (c) => count(await listAgents(ctx, c)) },
    { name: '14 GET keys', run: async (c) => count(await listAllKeys(ctx, c)) },
    { name: '15 GET skills', run: async (c) => count(await listSkills(ctx, c)) },
    {
      name: '15 GET skills/{name}',
      run: async (c, at) => (await getSkill(ctx, c, { name: at.skill })).files.length,
    },
    {
      name: '15 GET skills/{name}/releases',
      run: async (c, at) => count(await listSkillReleases(ctx, c, { name: at.skill })),
    },
    { name: '16 GET sources, first page', run: async (c) => count(await listSources(ctx, c, {})) },
  ];
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

type Statement = { text: string; values: unknown[] };
/** Every statement the app connection sends while `fn` runs, begin and commit left out. */
async function watching<T>(db: Db, fn: () => Promise<T>): Promise<{ value: T; sent: Statement[] }> {
  const sent: Statement[] = [];
  const options = db.$client.options as { debug?: unknown };
  options.debug = (_connection: number, text: string, values: unknown[]) => {
    if (!/^\s*(begin|commit|rollback)\b/i.test(text)) sent.push({ text, values });
  };
  try {
    return { value: await fn(), sent };
  } finally {
    options.debug = false;
  }
}

const REFUSED = new Set(['forbidden', 'insufficient_scope']);

/** One read for one caller: a warm-up, then `runs` timed calls. A refusal by role or key is the answer. */
async function measure(
  ctx: Ctx,
  read: Read,
  who: Who,
  caller: Caller,
  at: Paths,
  runs: number,
): Promise<{ result: Result; sent: Statement[] }> {
  // The key's prefix holds no skill, so the agent's read of one is the 404 of a hidden skill:
  // timed as the answer it is, with no rows. For the other two callers a 404 is a fault here.
  const once = () =>
    read.run({ ...caller, requestId: randomUUID() }, at).catch((error: unknown) => {
      if (who === 'agent' && error instanceof DomainError && error.code === 'not_found') return 0;
      throw error;
    });
  let warm: { value: number; sent: Statement[] };
  try {
    warm = await watching(ctx.db, once);
  } catch (error) {
    if (error instanceof DomainError && REFUSED.has(error.code)) {
      const result = {
        read: read.name,
        caller: who,
        ms: null,
        rows: null,
        statements: null,
        refused: error.code,
      };
      return { result, sent: [] };
    }
    throw new Error(`${read.name} as ${who}: ${(error as Error).message}`, { cause: error });
  }
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await once();
    times.push(performance.now() - started);
  }
  return {
    result: {
      read: read.name,
      caller: who,
      ms: Math.round(median(times) * 10) / 10,
      rows: warm.value,
      statements: warm.sent.length,
    },
    sent: warm.sent,
  };
}

type HybridResult = { read: string; caller: Who; p50: number; p95: number; rows: number };

/** The hybrid searches D31 sets its bar on: two words and the query vector, and a "who" question. */
function hybridReads(ctx: Ctx): Read[] {
  return [
    {
      name: 'S1 POST search, hybrid, two words and a near vector',
      run: async (c) => count(await search(ctx, c, { query: QUERY })),
    },
    {
      name: 'S2 POST search, hybrid, a who question',
      run: async (c) => count(await search(ctx, c, { query: `who knows ${QUERY}` })),
    },
  ];
}

/** The nearest-rank percentile, to a tenth of a millisecond. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
  return Math.round(at * 10) / 10;
}

/** One hybrid read for one caller: a warm-up, then `runs` timed calls. */
async function timeHybrid(
  read: Read,
  who: Who,
  caller: Caller,
  at: Paths,
  runs: number,
): Promise<HybridResult> {
  const once = () => read.run({ ...caller, requestId: randomUUID() }, at);
  const rows = await once();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await once();
    times.push(performance.now() - started);
  }
  return {
    read: read.name,
    caller: who,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    rows,
  };
}

/** A write that commits about every millisecond on its own connection, until the returned stop. */
function busyServer(db: Db): () => Promise<void> {
  let on = true;
  const loop = (async () => {
    while (on) {
      await db.$client`select pg_current_xact_id()`;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();
  return async () => {
    on = false;
    await loop;
  };
}

function hybridTable(rows: HybridResult[]): string {
  return [
    '| Read | Caller | p50 ms | p95 ms | Rows |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.read} | ${r.caller} | ${r.p50} | ${r.p95} | ${r.rows} |`),
  ].join('\n');
}

/** Something measured once: no warm-up, no median. */
async function onceOnly(
  ctx: Ctx,
  read: string,
  caller: string,
  fn: () => Promise<number>,
): Promise<Result> {
  const started = performance.now();
  const { value, sent } = await watching(ctx.db, fn);
  return {
    read,
    caller,
    ms: Math.round(performance.now() - started),
    rows: value,
    statements: sent.length,
  };
}

/**
 * explain (analyze, buffers) of each statement a read sent, as the same caller, rolled back. The
 * settings the read made for its transaction (the iterative scan, the readable set once per
 * request) are made again before each statement that came after them.
 */
async function explain(ctx: Ctx, caller: Caller, name: string, sent: Statement[]): Promise<void> {
  const rollback = new Error('rollback');
  const settings: Statement[] = [];
  for (const statement of sent) {
    if (/set_config\('app\.(workspace_id|principal_id|acts_as)'/.test(statement.text)) continue;
    if (/^\s*select set_config\(/i.test(statement.text)) {
      settings.push(statement);
      continue;
    }
    await withPrincipal(ctx.db, caller, async (tx) => {
      const client = (tx as unknown as { session: { client: Db['$client'] } }).session.client;
      for (const setting of settings) {
        await client.unsafe(setting.text, setting.values as never[]);
      }
      const plan = await client.unsafe(
        `explain (analyze, buffers) ${statement.text}`,
        statement.values as never[],
      );
      const lines = plan.map((row) => Object.values(row)[0] as string);
      console.log(`\n-- ${name}\n-- ${statement.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      console.log(lines.join('\n'));
      throw rollback;
    }).catch((error) => {
      if (error !== rollback) console.log(`-- could not explain: ${(error as Error).message}`);
    });
  }
}

const cell = (value: number | null | undefined) =>
  value === null || value === undefined ? '-' : String(value);

function table(results: Result[], before: Map<string, Result> | null): string {
  const head = before
    ? '| Read | Caller | Before ms | After ms | Change | Rows | Statements |\n|---|---|---|---|---|---|---|'
    : '| Read | Caller | Median ms | Rows | Statements |\n|---|---|---|---|---|';
  const lines = results.map((row) => {
    const was = before?.get(`${row.read}|${row.caller}`);
    const ms = row.refused
      ? `refused (${row.refused})`
      : `${row.ms}${(row.ms ?? 0) > GOAL_MS ? ' **over**' : ''}`;
    if (!before)
      return `| ${row.read} | ${row.caller} | ${ms} | ${cell(row.rows)} | ${cell(row.statements)} |`;
    const change =
      was?.ms && row.ms !== null ? `${Math.round(((row.ms - was.ms) / was.ms) * 100)}%` : '-';
    return `| ${row.read} | ${row.caller} | ${was?.refused ? 'refused' : cell(was?.ms)} | ${ms} | ${change} | ${cell(row.rows)} | ${cell(row.statements)} |`;
  });
  return [head, ...lines].join('\n');
}

/** What --keep writes and --attach reads: where the kept database is and who the callers are. */
type Kept = { database: string; kekFile: string; loaded: Loaded };

/** The admin and app connections of a database this script made, as createTestDatabase builds them. */
function urlsOf(database: string): { admin: string; app: string } {
  const at = (user?: string, password?: string) => {
    const url = new URL(testServerUrl());
    url.pathname = `/${database}`;
    if (user && password) {
      url.username = user;
      url.password = password;
    }
    return url.href;
  };
  const passwords = rolePasswords([at()]);
  return { admin: at(), app: at('onebrain_app', passwords.ONEBRAIN_APP_DB_PASSWORD) };
}

/** Throws unless `db` is on a database this script created: its name and the mark it left on it. */
async function assertOwn(db: Db): Promise<string> {
  const name = await currentDatabase(db);
  const [row] = await db.$client`
    select shobj_description(oid, 'pg_database') as mark from pg_database where datname = ${name}`;
  if (!OWN_DATABASE.test(name) || row?.mark !== MARK) {
    throw new Error(`Refusing to use ${name}: perf-reads did not create it`);
  }
  return name;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      json: { type: 'string' },
      compare: { type: 'string' },
      runs: { type: 'string', default: '10' },
      only: { type: 'string' },
      explain: { type: 'string' },
      keep: { type: 'string' },
      attach: { type: 'string' },
      drop: { type: 'string' },
      stale: { type: 'boolean' },
      writes: { type: 'boolean' },
      'never-analyzed': { type: 'boolean' },
      'search-scale': { type: 'boolean' },
      'search-runs': { type: 'string', default: '100' },
      busy: { type: 'boolean' },
      migrate: { type: 'boolean' },
    },
  });
  const server = new URL(testServerUrl());
  if (process.env.NODE_ENV === 'production' || !LOCAL.has(server.hostname)) {
    console.error(
      `perf-reads runs only on a local test Postgres (pnpm db:up), never on ${server.hostname}.`,
    );
    return 2;
  }
  const runs = Math.max(1, Number(values.runs) || 10);
  const note = (line: string) => console.error(line);
  const pools: Db[] = [];
  const open = (url: string): Db => {
    const db = createDb(url, { max: 2 });
    pools.push(db);
    return db;
  };
  const close = () => Promise.all(pools.splice(0).map((db) => closeDb(db)));
  const dropDatabase = async (name: string) => {
    await close();
    const root = open(server.href);
    await root.$client.unsafe(`drop database if exists ${name} with (force)`);
    await close();
  };

  if (values.drop) {
    const kept = JSON.parse(readFileSync(values.drop, 'utf8')) as Kept;
    await assertOwn(open(urlsOf(kept.database).admin));
    await dropDatabase(kept.database);
    rmSync(kept.kekFile, { force: true });
    rmSync(values.drop, { force: true });
    note(`dropped ${kept.database}`);
    return 0;
  }

  let created: string | null = null; // dropped at the end unless --keep
  const keyDir = mkdtempSync(join(tmpdir(), 'onebrain-perf-'));
  // A stop from outside drops the database too.
  const stop = () => {
    const name = created;
    created = null;
    void (name ? dropDatabase(name) : close()).finally(() => process.exit(130));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    let adminDb: Db;
    let kekFile: string;
    let loaded: Loaded;
    let loadMs = 0;
    const once: Result[] = [];
    if (values.attach) {
      const kept = JSON.parse(readFileSync(values.attach, 'utf8')) as Kept;
      adminDb = open(urlsOf(kept.database).admin);
      note(`attached to ${await assertOwn(adminDb)}`);
      ({ kekFile, loaded } = kept);
      if (values.migrate) {
        await runMigrations(urlsOf(kept.database).admin);
        note('migrations run again');
      }
    } else {
      const database = await createTestDatabase();
      created = new URL(database.url).pathname.slice(1);
      adminDb = open(database.url);
      // The database this run made, and nothing else: its name, and no workspace in it yet.
      const name = await currentDatabase(adminDb);
      const [held] = await adminDb.$client`select count(*)::int as n from workspaces`;
      if (!OWN_DATABASE.test(name) || name !== created || held?.n !== 0) {
        throw new Error(`Refusing to load ${name}: not the empty database this run created`);
      }
      await adminDb.$client.unsafe(`comment on database ${name} is '${MARK}'`);
      note(`database ${name}`);
      kekFile = values.keep ? `${values.keep}.kek` : join(keyDir, 'kek.key');
      writeFileSync(kekFile, randomBytes(32).toString('base64'), { mode: 0o600 });
      loaded = null as unknown as Loaded;
    }
    const ctx: Ctx = {
      db: open(urlsOf(await currentDatabase(adminDb)).app),
      queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
      keys: new LocalKeyStore(kekFile),
      identity: {} as Ctx['identity'],
      // With --search-scale, every search gets topic 0's center as its query vector.
      embed: async () =>
        loaded?.searchScale
          ? { embedding: loaded.searchScale.queryVector, modelId: PERF_MODEL }
          : null,
      env: loadEnv({}),
    };
    const paths = (who: Who): Paths => ({
      ...loaded.landmarks,
      top: who === 'agent' ? loaded.landmarks.prefix : '',
      wide: who === 'agent' ? loaded.landmarks.prefixWide : loaded.landmarks.wide,
      file: who === 'agent' ? loaded.landmarks.prefixFile : loaded.landmarks.wideFile,
    });

    if (!values.attach) {
      const loadStarted = Date.now();
      loaded = await load(
        adminDb,
        ctx,
        urlsOf(created as string).admin,
        note,
        values['never-analyzed'] === true,
      );
      loadMs = Date.now() - loadStarted;
      note(`loaded in ${loadMs} ms: ${JSON.stringify(loaded.facts)}`);
      if (values['search-scale']) {
        const scale = await loadSearchScale(adminDb, ctx, loaded, note);
        loaded.searchScale = scale;
        loaded.facts = {
          ...loaded.facts,
          memories: scale.memories,
          chunks: scale.chunks,
          embeddings: scale.embeddings,
          chunksNearTheQuery: scale.nearTheQuery,
        };
        loadMs = Date.now() - loadStarted;
      }
      if (values.keep) {
        const kept: Kept = { database: created as string, kekFile, loaded };
        writeFileSync(values.keep, JSON.stringify(kept, null, 2));
        note(`kept: --attach ${values.keep} reads it again, --drop ${values.keep} ends it`);
        created = null;
      }
      // Before any analyze: the statistics say the tables are as small as before the load.
      for (const read of reads(ctx, loaded).slice(1, 3)) {
        const fresh = { ...loaded.member, requestId: randomUUID() };
        once.push(
          await onceOnly(ctx, `${read.name}, before analyze`, 'member', () =>
            read.run(fresh, paths('member')),
          ),
        );
        note(`${once.at(-1)?.read}: ${once.at(-1)?.ms} ms`);
      }
      if (values.stale) {
        // Stop here, statistics untouched: with --keep, the state to explain a plan in.
        console.log(`\nMeasured once, before any analyze:\n\n${table(once, null)}`);
        return 0;
      }
      // The reads below are the ones a server serves all day: with what autovacuum has done by then.
      const merged = await settle(adminDb);
      note(`analyzed, and ${merged} pages of new index entries merged`);
    }

    const callers: Record<Who, Caller> = {
      admin: loaded.admin,
      member: loaded.member,
      agent: loaded.agent,
    };
    const results: Result[] = [];
    for (const read of reads(ctx, loaded)) {
      if (values.only && !read.name.includes(values.only)) continue;
      for (const who of ['admin', 'member', 'agent'] as const) {
        const { result, sent } = await measure(ctx, read, who, callers[who], paths(who), runs);
        results.push(result);
        note(`${result.read} | ${who} | ${result.refused ?? `${result.ms} ms`}`);
        if (values.explain && read.name.includes(values.explain) && !result.refused) {
          await explain(ctx, callers[who], `${read.name} as ${who}`, sent);
        }
      }
    }

    const searchRuns = Math.max(20, Number(values['search-runs']) || 100);
    const hybrid: HybridResult[] = [];
    if (loaded.searchScale) {
      const stopBusy = values.busy
        ? busyServer(open(urlsOf(await currentDatabase(adminDb)).admin))
        : null;
      try {
        for (const read of hybridReads(ctx)) {
          if (values.only && !read.name.includes(values.only)) continue;
          for (const who of ['admin', 'member', 'agent'] as const) {
            const row = await timeHybrid(read, who, callers[who], paths(who), searchRuns);
            hybrid.push(row);
            note(`${row.read} | ${who} | p50 ${row.p50} ms | p95 ${row.p95} ms`);
            if (values.explain && read.name.includes(values.explain)) {
              const { sent } = await watching(ctx.db, () =>
                read.run({ ...callers[who], requestId: randomUUID() }, paths(who)),
              );
              await explain(ctx, callers[who], `${read.name} as ${who}`, sent);
            }
          }
        }
      } finally {
        await stopBusy?.();
      }
    }

    // The two writes, once each, last: they change what the reads above looked at.
    if ((!values.attach && !values.only) || values.writes) {
      once.push(
        await onceOnly(ctx, 'PUT files, one file', 'admin', async () => {
          await putFile(
            ctx,
            { ...loaded.admin, requestId: randomUUID() },
            { path: `${loaded.landmarks.wide}/perf-new.md`, body: 'one new file', baseVersion: 0 },
          );
          return 1;
        }),
        await onceOnly(ctx, 'POST nodes/move, a 1,000-node folder', 'admin', async () => {
          const moved = await moveNode(
            ctx,
            { ...loaded.admin, requestId: randomUUID() },
            { path: loaded.landmarks.big, to: `${loaded.landmarks.big}-moved` },
          );
          return moved.moved;
        }),
      );
    }

    const before = values.compare
      ? new Map(
          (JSON.parse(readFileSync(values.compare, 'utf8')).results as Result[]).map((row) => [
            `${row.read}|${row.caller}`,
            row,
          ]),
        )
      : null;
    console.log(`\nSize: ${JSON.stringify(loaded.facts)}\n`);
    console.log(table(results, before));
    if (once.length > 0) console.log(`\nMeasured once:\n\n${table(once, null)}`);
    if (hybrid.length > 0) {
      const busy = values.busy ? ', a write committed about every millisecond beside it' : '';
      console.log(
        `\nHybrid search at ${loaded.facts.memories} memories${busy}, ${searchRuns} runs:\n\n${hybridTable(hybrid)}`,
      );
      const over = hybrid.filter((row) => row.p50 > 150 || row.p95 > 300);
      console.log(
        `\nD31: p50 at most 150 ms and p95 at most 300 ms. ${over.length} of ${hybrid.length} rows over.`,
      );
    }
    const over = results.filter((row) => (row.ms ?? 0) > GOAL_MS);
    const answered = results.filter((row) => !row.refused).length;
    console.log(`\n${over.length} of ${answered} reads over ${GOAL_MS} ms.`);
    if (values.json) {
      writeFileSync(
        values.json,
        JSON.stringify({ facts: loaded.facts, loadMs, results, once, hybrid }, null, 2),
      );
    }
    return 0;
  } finally {
    rmSync(keyDir, { recursive: true, force: true });
    if (created) await dropDatabase(created);
    await close();
  }
}

process.exitCode = await main();
