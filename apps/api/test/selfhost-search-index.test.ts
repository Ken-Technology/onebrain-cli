// The index search walks on a big table, built and renewed by the server itself (DEV-33138):
// deploy/selfhost/onebrain-search-index against a Postgres of its own, in the container, as the
// `backup` service runs it, and from outside as a cloud's admin, as a VM's unit does
// (deploy/cloud/backup.sh search-index). A few thousand vectors stand for a big table:
// ONEBRAIN_INDEX_FROM sets the size it builds from. Skipped where there is no Docker, but in CI.
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closeDb, createDb, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEARCH_INDEX_LOCK } from '../../../packages/db/src/migrate.ts';
import {
  FILE_LISTS_INDEX,
  filters,
  LISTS_INDEX,
  MEMORY_LISTS_INDEX,
  nearestScored,
  reading,
} from '../../../packages/domain/src/search/query.ts';
import { type Fixture, setup } from '../../../packages/domain/test/search/fixture.ts';
import { RESTIC_MS as DOCKER_MS } from './restic-image.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = readFileSync(`${root}deploy/selfhost/onebrain-search-index`, 'utf8');
const image = /image: (pgvector\/\S+)/.exec(readFileSync(`${root}docker-compose.yml`, 'utf8'))?.[1];
const run = promisify(execFile);
const noDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0;
const container = `onebrain-search-index-${process.pid}-${randomBytes(4).toString('hex')}`;
const NEW = 'chunk_embeddings_embedding_lists_new';
/**
 * The words of a sixteenth of the chunks (365-recall-stem-counts.sql), those of a 256th and the memories
 * that are not live (443-recall-stems-over.sql), the kinds by time (401-search-kept.sql).
 */
const SMALL = [
  ['chunks', 'chunks_search_sample_idx'],
  ['chunks', 'chunks_search_fine_idx'],
  ['memories', 'memories_not_live_idx'],
  ['memories', 'memories_kind_valid_from_idx'],
] as const;
/** The size the tests build from. */
const FROM = 1_000;

const docker = async (...args: string[]) => (await run('docker', args)).stdout.trim();

describe('deploy/selfhost/onebrain-search-index, by its text', () => {
  it('builds the index search looks for, from 20,000 vectors on, under the lock migrate knows', () => {
    expect(script).toContain('FROM=${ONEBRAIN_INDEX_FROM:-20000}');
    expect(script).toContain('PARTS_FROM=${ONEBRAIN_PARTS_FROM:-2000000}');
    // Each by its name without the end, and the one of everything before the two of a part.
    const looks = [...script.matchAll(/^ *look (\S+) .* (on|off)$/gm)].map(([, base, part]) => [
      `${base}_idx`,
      part,
    ]);
    expect(looks).toEqual([
      [LISTS_INDEX, 'off'],
      [MEMORY_LISTS_INDEX, 'on'],
      [FILE_LISTS_INDEX, 'on'],
    ]);
    expect(script).toContain(`pg_try_advisory_lock(${SEARCH_INDEX_LOCK})`);
  });

  it('is in the image, where the backup service finds it', () => {
    const dockerfile = readFileSync(`${root}deploy/selfhost/Dockerfile.postgres`, 'utf8');
    expect(dockerfile).toMatch(
      /^COPY --chmod=755 .*\bonebrain-search-index\b.* \/usr\/local\/bin\/$/m,
    );
  });
});

describe.skipIf(noDocker && !process.env.CI)(
  'onebrain-search-index, with a real Postgres',
  { timeout: DOCKER_MS },
  () => {
    let fx: Fixture;
    let name = '';
    const before = process.env.DATABASE_URL;
    const url = (database: string) => new URL(`/${database}`, process.env.DATABASE_URL).href;

    /** Runs it in the container, over standard input. */
    async function build(env: Record<string, string> = {}, setPath = '', args = '') {
      const vars = Object.entries({ PGDATABASE: name, ONEBRAIN_INDEX_FROM: String(FROM), ...env });
      const child = run('docker', [
        ...[
          'exec',
          '--interactive',
          ...vars.flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        ],
        ...[container, 'bash', '-c', `${setPath} exec bash -s ${args}`],
      ]);
      child.child.stdin?.end(script);
      return child.then(
        ({ stdout }) => ({ code: 0, said: stdout.trim(), log: '' }),
        ({ code, stdout, stderr }) => ({ code, said: stdout.trim(), log: stderr as string }),
      );
    }

    /** Memories up to `size`, each with a dense vector of its own, made without a model. */
    async function growTo(size: number) {
      await fx.admin.transaction(async (tx) => {
        await tx.execute(sql`
          insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
          select ${fx.kenso}, n.id, '\\x00'::bytea, 'accepted', now(), ${fx.a}, 'm-' || i
            from nodes n, generate_series((select count(*) from memories) + 1, ${size}::int) i
           where n.workspace_id = ${fx.kenso} and n.path = 'crowd'`);
        await tx.execute(sql`
          insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
          select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
            from memories m where not exists (select 1 from chunks c where c.owner_id = m.id)`);
        await tx.execute(sql`
          insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
          select c.workspace_id, c.id, c.node_id, null, 'fake',
                 (select array_agg(((hashint8(substring(m.dedupe_key from 3)::bigint * 1031 + j) & 2147483647) % 20001) / 10000.0 - 1 order by j)
                    from generate_series(1, 1024) j)::halfvec(1024)
            from chunks c join memories m on m.id = c.owner_id
           where not exists (select 1 from chunk_embeddings e where e.chunk_id = c.id)`);
      });
      await fx.admin.execute(sql`analyze memories, chunks, chunk_embeddings`);
    }

    /** The indexes of lists there are, by name, with whether they are valid and their lists. */
    const indexes = async () => {
      const rows = await fx.admin.execute<{ name: string; valid: boolean; lists: number }>(sql`
        select c.relname::text as name, i.indisvalid as valid,
               substring(array_to_string(c.reloptions, ',') from '\\d+')::int as lists
          from pg_index i join pg_class c on c.oid = i.indexrelid join pg_am a on a.oid = c.relam
         where a.amname = 'ivfflat' order by 1`);
      return rows.map((row) => ({ ...row }));
    };

    /** Whether search finds the memory whose own vector it asks with, and walked the lists for it. */
    async function searched() {
      return withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
        // On a table this small it would rank everything (what it knows is left out for that), or scan it:
        // walk, as on a big one.
        await tx.execute(sql`select set_config('hnsw.max_scan_tuples', '500', true),
          set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`);
        // Of each index, not their sum: a session's scans count on for up to a second after their
        // transaction, and those of an old index go with it when it is dropped meanwhile.
        const scans = async () => {
          const rows = await tx.execute<{ id: string; scans: number }>(sql`
            select c.oid::text as id, coalesce(pg_stat_get_xact_numscans(c.oid), 0)::int as scans
              from pg_class c join pg_am a on a.oid = c.relam where a.amname = 'ivfflat'`);
          return new Map(rows.map((row) => [row.id, row.scans]));
        };
        const [own] = await tx.execute<{ id: string; vector: string }>(sql`
          select e.chunk_id as id, e.embedding::text as vector from chunk_embeddings e
            join chunks c on c.id = e.chunk_id join memories m on m.id = c.owner_id
           where m.dedupe_key = 'm-7'`);
        const vector = JSON.parse(own?.vector ?? '[]') as number[];
        const start = await scans();
        const where = filters(['memory'], null, null);
        const known = { ...(await reading(tx, where)), readable: null, kept: null };
        const [first] = await nearestScored(tx, vector, 'fake', where, known);
        const lists = [...(await scans())].some(([id, count]) => count > (start.get(id) ?? 0));
        // In the statistics at this commit, which the script reads before it takes an index away.
        await tx.execute(sql`select pg_stat_force_next_flush()`);
        return { found: first?.id === own?.id, lists };
      });
    }

    /** Holds a write open, so that a build waits half way, with its index there and not valid. */
    async function stall(table = 'chunk_embeddings') {
      const db = createDb(url(name), { max: 1 });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((locked) => {
        held = db.$client.begin(async (tx) => {
          await tx`lock table ${tx(table)} in row exclusive mode`;
          locked();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      return async () => {
        release();
        await held;
        await closeDb(db);
      };
    }
    const started = async (
      there = async () => (await indexes()).some((one) => one.name === NEW),
    ) => {
      while (!(await there())) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    /** Whether a small index is valid, null when it is not there. Recall uses its sample only when valid. */
    const small = async (index: string) => {
      const [row] = await fx.admin.execute<{ valid: boolean | null; used: boolean }>(sql`
        select (select indisvalid from pg_index where indexrelid = to_regclass(${`public.${index}`})) as valid,
               stems_sample_ready() as used`);
      if (index === SMALL[0][1]) expect(row?.used).toBe(row?.valid === true);
      return row?.valid ?? null;
    };
    const allSmall = async () => {
      const found = [];
      for (const [, index] of SMALL) found.push(await small(index));
      return found;
    };
    const NONE = SMALL.map(() => null);
    const ALL = SMALL.map(() => true);
    /** How many pages of the lists are in Postgres's own memory, and how many there are. */
    const held = async (index = LISTS_INDEX) => {
      const [row] = await fx.admin.execute<{ held: number; pages: number }>(sql`
        select (select count(*)::int from pg_buffercache b
                 where b.relfilenode = pg_relation_filenode(i) and b.relforknumber = 0
                   and b.reldatabase = (select oid from pg_database where datname = current_database())) as held,
               (pg_relation_size(i) / 8192)::int as pages
          from to_regclass(${`public.${index}`}) i`);
      return row;
    };
    /** Puts the lists out of Postgres's memory, as a backup leaves them. */
    const push = (index = LISTS_INDEX) =>
      fx.admin.execute(sql`select pg_buffercache_evict(bufferid) from pg_buffercache
        where relfilenode = pg_relation_filenode(${`public.${index}`}::regclass)`);
    const load = (env: Record<string, string> = {}) => build(env, '', 'load');
    const LOADED = { code: 0, said: 'The search index is in memory.', log: '' };
    const dropAll = async () => {
      for (const one of await indexes()) await fx.admin.execute(sql.raw(`drop index ${one.name}`));
    };
    const holdsLock = sql`from pg_locks where locktype = 'advisory' and objid = ${SEARCH_INDEX_LOCK}`;

    /** What a run answers whose build is stopped half way: cancelled, as the migrate step does when it
     * needs the table (packages/db/src/migrate.ts), or its session ended. */
    async function stopped(how: 'cancel' | 'terminate', run: typeof build) {
      const release = await stall();
      const building = run();
      await started();
      await fx.admin.execute(sql`select ${sql.raw(`pg_${how}_backend`)}(pid) ${holdsLock}`);
      await release();
      return building;
    }
    const CANCELLED = {
      code: 0,
      said: 'The build of the search index was cancelled, as a deploy does that needs its table. The next run tries again.',
    };

    /** A database of its own with a bare table of vectors, gone after `work`. */
    async function inDatabase(
      database: string,
      type: string,
      work: (client: ReturnType<typeof createDb>['$client']) => Promise<void>,
    ) {
      await fx.admin.execute(sql.raw(`create database ${database}`));
      const db = createDb(url(database), { max: 1 });
      try {
        await db.$client.unsafe(`create extension vector;
          create unlogged table chunk_embeddings (model_id text, embedding ${type}, file_chunk boolean);
          create unlogged table chunks (id uuid, search tsvector);
          create unlogged table memories (id uuid, workspace_id uuid, kind text, status text, valid_from timestamptz, valid_to timestamptz)`);
        await work(db.$client);
      } finally {
        await closeDb(db);
        await fx.admin.execute(sql.raw(`drop database ${database} with (force)`));
      }
    }

    beforeAll(async () => {
      const start = () =>
        docker(
          ...['run', '--detach', '--rm', '--name', container, '--publish', '127.0.0.1::5432'],
          // A disk with room for less than half an index of 2,000 vectors. And an init: as process 1,
          // Postgres would take the psql of a killed run for its own and restart when that fails.
          ...['--tmpfs', '/small:size=2m', '--init'],
          ...['--env', 'POSTGRES_PASSWORD=postgres', '--env', 'POSTGRES_DB=onebrain', image ?? ''],
        );
      // Docker does not look whether another process has the port it picks: then it takes the next.
      for (let tries = 1; ; tries++) {
        try {
          await start();
          break;
        } catch (error) {
          if (tries === 10 || !String(error).includes('address already in use')) throw error;
          await run('docker', ['rm', '--force', '--volumes', container]).catch(() => {});
        }
      }
      const port = (await docker('port', container, '5432/tcp')).split('\n')[0]?.split(':').at(-1);
      process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${port}/onebrain`;
      // Over TCP: while a new database is made, Postgres answers on the socket alone.
      const ready = ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-d', 'onebrain'];
      while (spawnSync('docker', ready, { stdio: 'ignore' }).status !== 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      fx = await setup();
      const [made] = await fx.admin.execute<{ name: string }>(
        sql`select current_database() as name`,
      );
      name = made?.name ?? '';
      await fx.admin.execute(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
        values (${fx.kenso}, null, 'folder', 'crowd', 'crowd', '{}'::uuid[], ${fx.a}, 'workspace', 'open', 'inherit')`);
      await growTo(FROM);
    }, DOCKER_MS);
    afterAll(async () => {
      await fx?.close();
      if (before === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = before;
      await run('docker', ['rm', '--force', '--volumes', container]).catch(() => {});
    }, DOCKER_MS);

    it('can not be run by the roles the app and the worker use', async () => {
      for (const role of ['onebrain_app', 'onebrain_worker', 'onebrain_loop']) {
        const { code, said } = await build({ PGUSER: role });
        expect({ code, said }).toEqual({
          code: 1,
          said: 'The search index can only be built by the admin of the database.',
        });
      }
      expect(await indexes()).toEqual([]);
      expect(await load()).toEqual({
        code: 0,
        said: 'The search index is not loaded: it is not there, or shared_buffers cannot hold it with a quarter to spare.',
        log: '',
      });
    });

    it('builds nothing under the size, and says so without an error', async () => {
      const { code, said } = await build({ ONEBRAIN_INDEX_FROM: String(FROM + 1) });
      expect({ code, said }).toEqual({
        code: 0,
        said: 'The search index is not needed yet: 1,000 vectors.',
      });
      expect(await indexes()).toEqual([]);
      expect(await allSmall()).toEqual(NONE);
      expect(await searched()).toEqual({ found: true, lists: false });
    });

    it('builds nothing with too little disk, and says what is missing', async () => {
      // 5 GB and 8 KB a vector: one byte under it, by a df that stands in for the real one.
      const stub = `mkdir -p /tmp/stub && printf '#!/bin/sh\\necho Avail\\necho 5008191999\\n' >/tmp/stub/df && chmod +x /tmp/stub/df; PATH=/tmp/stub:$PATH`;
      const { code, said } = await build({}, stub);
      expect({ code, said }).toEqual({
        code: 1,
        said: 'The search index needs 5.0 GB of free disk for 1,000 vectors, and the database has 5.0 GB.',
      });
      expect(await indexes()).toEqual([]);
      expect(await searched()).toEqual({ found: true, lists: false });
    });

    /** What a container with `limit` bytes shows, `used` of them in use and 10 MB of that files. */
    async function memory(limit: string, used: number) {
      await docker(
        ...['exec', container, 'sh', '-c'],
        `mkdir -p /tmp/cgroup && cd /tmp/cgroup && echo ${limit} >memory.max && echo ${used} >memory.current
         printf 'anon 1\\nfile 10000000\\nshmem 0\\n' >memory.stat; chmod -R a+rX /tmp/cgroup`,
      );
      return { ONEBRAIN_CGROUP: '/tmp/cgroup' };
    }

    it('builds nothing with too little memory, and says what is missing', async () => {
      // 90% of 250 MB, less 50 in use but for its 10 of files, less 134 of shared buffers: 51 MB.
      // With 70 in use it has 31, and the smallest index takes 32.
      const own = await memory('250000000', 70_000_000);
      const { code, said } = await build(own);
      expect(code).toBe(1);
      expect(said).toMatch(
        /^The search index needs 0\.0 GB of memory for 1,000 vectors, and a build may take 0\.0 GB here\.$/,
      );
      expect(await indexes()).toEqual([]);
      // A container with no limit of its own goes by the size the setup names.
      const named = { ...(await memory('max', 70_000_000)), ONEBRAIN_DATABASE_MEMORY: '250000000' };
      expect(await build(named)).toMatchObject({ code, said });
      expect(await indexes()).toEqual([]);
      // Nor where it cannot tell what Postgres may take.
      const unknown = await build({ ONEBRAIN_CGROUP: '/nowhere' });
      expect(unknown.code).toBe(1);
      expect(await indexes()).toEqual([]);
    });

    it('builds it at the size, search walks it, and another run does nothing', async () => {
      expect(await build()).toMatchObject({
        code: 0,
        said: 'The search index is built: 1,000 vectors in 10 lists.',
      });
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 10 }]);
      expect(await searched()).toEqual({ found: true, lists: true });
      // Loaded: every page of it is in Postgres's own memory.
      await fx.admin.execute(sql`create extension if not exists pg_buffercache`);
      const loaded = await held();
      expect(loaded?.pages).toBeGreaterThan(100);
      expect(loaded?.held).toBe(loaded?.pages);
      expect(await build()).toMatchObject({ code: 0, said: 'The search index is up to date.' });
      // One vector short of twice as many.
      await growTo(2 * FROM - 1);
      expect(await build()).toMatchObject({ code: 0, said: 'The search index is up to date.' });
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 10 }]);
    });

    it('only loads it with `load`, until it stays, one at a time, not beside a dump, and without an error where it cannot', async () => {
      const [before] = await indexes();
      await push();
      expect((await held())?.held).toBe(0);
      const other = createDb(url(name), { max: 1 });
      try {
        await other.$client`select pg_advisory_lock(33138002)`;
        expect(await load()).toEqual({
          code: 0,
          said: 'Another run is loading the search index. This one has nothing to do.',
          log: '',
        });
        await other.$client`select pg_advisory_unlock(33138002)`;
        await other.$client`set application_name = 'pg_dump'`;
        expect(await load()).toEqual({
          code: 0,
          said: 'A backup is running, so the search index is loaded after it.',
          log: '',
        });
        expect((await held())?.held).toBe(0);
      } finally {
        await closeDb(other);
      }
      // A size it is due to be built at changes nothing: it is no build.
      expect(await load({ ONEBRAIN_INDEX_NOW: '1' })).toEqual(LOADED);
      const loaded = await held();
      expect(loaded?.held).toBe(loaded?.pages);
      expect(await indexes()).toEqual([before]);
      // Busier pages that push out what it loads: here what each of the first `pushed` rounds loaded.
      const pushedOut = async (pushed: number) => {
        await push();
        await fx.admin.execute(
          sql.raw(`create schema busy; grant usage on schema busy to public;
          create sequence busy.rounds;
          create function busy.pg_prewarm(i regclass, mode text, fork text, first bigint, last bigint)
            returns void language plpgsql security definer as $$ begin
              perform public.pg_prewarm(i, mode, fork, first, last);
              if nextval('busy.rounds') <= ${pushed} then
                perform pg_buffercache_evict(bufferid) from pg_buffercache
                  where relfilenode = pg_relation_filenode(i);
              end if;
            end $$`),
        );
        try {
          const result = await load({ PGOPTIONS: '-c search_path=busy,public' });
          const [row] = await fx.admin.execute<{ rounds: number }>(
            sql`select last_value::int as rounds from busy.rounds`,
          );
          return { ...result, rounds: row?.rounds };
        } finally {
          await fx.admin.execute(sql`drop schema busy cascade`);
        }
      };
      // The second round finds nothing and loads it all, and the third one finds it.
      expect(await pushedOut(1)).toEqual({ ...LOADED, rounds: 3 });
      expect((await held())?.held).toBe(loaded?.pages);
      expect(await pushedOut(9)).toEqual({
        code: 0,
        said: 'The search index is not all in memory: the last of 5 loads found 0% of it there.',
        log: '',
        rounds: 5,
      });
      // A role that may not, as a cloud's admin where the extension is not allowed.
      await push();
      await fx.admin.execute(sql`drop extension pg_prewarm`);
      const refused = await load({ PGUSER: 'onebrain_app' });
      expect(refused).toMatchObject({ code: 0, said: expect.stringContaining('ERROR: ') });
      expect((await held())?.held).toBe(0);
      // Nor does a run that builds nothing load it, as each deploy starts one, also with the extension there.
      await fx.admin.execute(sql`create extension pg_prewarm`);
      expect(await build()).toMatchObject({ code: 0, said: 'The search index is up to date.' });
      expect((await held())?.held).toBe(0);
    });

    it.each(SMALL)(
      'builds the small index of %s also where the lists are up to date, and once',
      async (_, index) => {
        expect(await allSmall()).toEqual(ALL); // the first run, before the lists
        await fx.admin.execute(sql.raw(`drop index ${index}`));
        expect(await build()).toMatchObject({
          code: 0,
          said: 'The search index is up to date, and the small indexes beside it are built.',
        });
        expect(await allSmall()).toEqual(ALL);
        expect(await build()).toMatchObject({ code: 0, said: 'The search index is up to date.' });
      },
    );

    it.each(SMALL)(
      'takes the small index of %s away when its build was cancelled or failed, and builds one that was cut off anew',
      async (table, index) => {
        const there = async () => (await small(index)) !== null;
        const ends: ['cancel' | 'terminate', object][] = [
          ['cancel', CANCELLED],
          [
            'terminate',
            {
              code: 1,
              said: 'The search index could not be built. The lines above this one in the log say why.',
            },
          ],
        ];
        for (const [how, answer] of ends) {
          await fx.admin.execute(sql.raw(`drop index ${index}`));
          const release = await stall(table);
          const building = build();
          await started(there);
          expect(await small(index)).toBe(false);
          await fx.admin.execute(sql`select ${sql.raw(`pg_${how}_backend`)}(pid) ${holdsLock}`);
          await release();
          expect(await building).toMatchObject(answer);
          expect(await small(index)).toBeNull();
          expect(await build()).toMatchObject({ code: 0 });
          expect(await allSmall()).toEqual(ALL);
        }
        // What a run leaves that was killed half way: there, and not valid.
        await fx.admin.execute(
          sql`update pg_index set indisvalid = false where indexrelid = ${`public.${index}`}::regclass`,
        );
        expect(await small(index)).toBe(false);
        expect(await build()).toMatchObject({ code: 0 });
        expect(await allSmall()).toEqual(ALL);
      },
    );

    /** A clock that says this hour, for the shell of the script. */
    const at = (hour: string) =>
      `mkdir -p /tmp/at${hour} && printf '#!/bin/sh\\necho ${hour}\\n' >/tmp/at${hour}/date && chmod +x /tmp/at${hour}/date; PATH=/tmp/at${hour}:$PATH`;

    it('leaves a renewal for the night when the vectors have only doubled, and says so without an error', async () => {
      await growTo(2 * FROM);
      await push();
      for (const hour of ['04', '07', '12']) {
        expect(await build({}, at(hour))).toMatchObject({
          code: 0,
          said: 'The search index is due to be renewed: 2,000 vectors. That waits for the next run from 05:00 to 07:00 UTC.',
        });
      }
      // Nothing new, so nothing to load.
      expect((await held())?.held).toBe(0);
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 10 }]);
      expect(await searched()).toEqual({ found: true, lists: true });
      // What it would lack is said at any hour, not first in the night.
      const short = { ...(await memory('250000000', 70_000_000)) };
      expect(await build(short, at('12'))).toMatchObject({
        code: 1,
        said: expect.stringContaining('GB of memory for 2,000 vectors'),
      });
    });

    it.each([
      ['in the night', {}, at('05')],
      ['at noon for a person who cannot wait', { ONEBRAIN_INDEX_NOW: '1' }, at('12')],
    ])('renews it %s', async (_, env, path) => {
      expect(await build(env, path)).toMatchObject({
        code: 0,
        said: 'The search index is built: 2,000 vectors in 20 lists.',
      });
      // As it was, for what comes next.
      const note = `Built for ${FROM} vectors, most of fake`;
      await fx.admin.execute(sql.raw(`comment on index ${LISTS_INDEX} is '${note}'`));
    });

    it('builds a new one beside the old once the vectors have doubled, while search and saves go on, and a second run ends at once', async () => {
      const release = await stall();
      let ended = false;
      const building = build({}, at('06')).finally(() => {
        ended = true;
      });
      await started();
      expect(await indexes()).toEqual([
        { name: LISTS_INDEX, valid: true, lists: 20 },
        { name: NEW, valid: false, lists: 20 },
      ]);
      expect(await build()).toMatchObject({
        code: 0,
        said: 'Another run is building the search index. This one has nothing to do.',
      });
      expect(ended).toBe(false);
      // Search and a save each go on while it waits, while it builds, and while the names change.
      const save = () =>
        fx.admin.execute(sql`set lock_timeout = '1s'`).then(() =>
          fx.admin.execute(sql`update chunk_embeddings set embedding = embedding
            where chunk_id = (select chunk_id from chunk_embeddings limit 1)`),
        );
      const answers = [await searched()];
      await save();
      const freed = release();
      while (!ended) {
        answers.push(await searched());
        await save();
      }
      await freed;
      expect(await building).toMatchObject({
        code: 0,
        said: 'The search index is built: 2,000 vectors in 20 lists.',
      });
      answers.push(await searched());
      expect(answers.length).toBeGreaterThan(2);
      expect(answers.filter(({ found, lists }) => !found || !lists)).toEqual([]);
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 20 }]);
    });

    it('takes away at once what it made when the disk is full, says that error, and leaves the index in use', async () => {
      // Its new index goes to the small disk. Without its note the old one is due to be renewed.
      await docker('exec', container, 'chown', 'postgres', '/small');
      await fx.admin.execute(sql`create tablespace small location '/small'`);
      await fx.admin.execute(sql`grant create on tablespace small to onebrain_owner`);
      await fx.admin.execute(sql.raw(`alter database ${name} set default_tablespace = small`));
      await fx.admin.execute(sql.raw(`comment on index ${LISTS_INDEX} is null`));
      const { code, said, log } = await build();
      expect({ code, said }).toEqual({
        code: 1,
        said: 'The search index could not be built. The lines above this one in the log say why.',
      });
      expect(log.match(/ERROR: .*/g)).toEqual([expect.stringContaining('No space left on device')]);
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 20 }]);
      expect(await searched()).toEqual({ found: true, lists: true });
      const used = await docker('exec', container, 'df', '--output=used', '-k', '/small');
      expect(used.split('\n').at(-1)?.trim()).toBe('0');
      await fx.admin.execute(sql.raw(`alter database ${name} reset default_tablespace`));
      await fx.admin.execute(sql`drop tablespace small`);
    });

    it('shows no password on a command line, though the container has an address with one', async () => {
      await dropAll();
      const release = await stall();
      const secret = randomBytes(8).toString('hex');
      const building = build({
        DATABASE_URL: `postgres://postgres:${secret}@127.0.0.1:5432/${name}`,
      });
      await started();
      const lines = await docker(
        ...['exec', container, 'sh', '-c', 'cat /proc/[0-9]*/cmdline | tr "\\0" " "'],
      );
      await release();
      expect(await building).toMatchObject({ code: 0 });
      expect(lines).toContain('/psql -X');
      expect(lines).not.toContain(secret);
    });

    it('ends without an error when a deploy cancels its build, and takes away what it made', async () => {
      await dropAll();
      expect(await stopped('cancel', build)).toMatchObject(CANCELLED);
      expect(await indexes()).toEqual([]);
    });

    it('clears away a build that was cut off, and one a person made that failed, and builds', async () => {
      await dropAll();
      // Its session dies while Postgres still answers: the run itself clears it away.
      expect(await stopped('terminate', build)).toMatchObject({
        code: 1,
        said: 'The search index could not be built. The lines above this one in the log say why.',
        log: expect.stringContaining('terminating connection'),
      });
      expect(await indexes()).toEqual([]);
      // The run and its psql are killed: Postgres ends the build within 10 seconds, and it stays.
      const release = await stall();
      const cut = build();
      await started();
      await docker(
        ...['exec', container, 'sh', '-c'],
        "kill -9 $(grep -lxzE '.*/psql|-s' /proc/[0-9]*/cmdline | cut -d/ -f3)",
      );
      expect((await cut).code).toBe(137);
      while ((await fx.admin.execute(sql`select 1 ${holdsLock}`)).length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await release();
      expect(await indexes()).toEqual([{ name: NEW, valid: false, lists: 20 }]);
      expect(await searched()).toEqual({ found: true, lists: false });
      await expect(
        fx.admin.execute(
          sql.raw(
            `create unique index concurrently ${LISTS_INDEX} on chunk_embeddings (workspace_id)`,
          ),
        ),
      ).rejects.toThrow();
      expect(await build()).toMatchObject({ code: 0 });
      expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 20 }]);
      expect(await searched()).toEqual({ found: true, lists: true });
    });

    it('builds again at once when most vectors are another model’s, whose centres the old one never saw', async () => {
      await fx.admin.execute(sql`update chunk_embeddings set model_id = 'other, new'`);
      expect(await build({}, at('12'))).toMatchObject({
        said: expect.stringContaining('is built'),
      });
      expect(await build()).toMatchObject({ said: 'The search index is up to date.' });
      await fx.admin.execute(sql`update chunk_embeddings set model_id = 'fake'`);
    });

    it('leaves it dropped while it is switched off, and search answers from the graph', async () => {
      await fx.admin.execute(sql.raw(`alter database ${name} set onebrain.search_index = 'off'`));
      await dropAll();
      expect(await build()).toMatchObject({
        code: 0,
        said: 'The search index is switched off.',
      });
      expect(await indexes()).toEqual([]);
      expect(await searched()).toEqual({ found: true, lists: false });
      await fx.admin.execute(sql.raw(`alter database ${name} reset onebrain.search_index`));
    });

    it('takes fewer lists where memory is short, down to a third', async () => {
      // 2,000 vectors: 20 lists take 34.3 MB and 7 take 32.8. Here are 33.8.
      const env = await memory('250000000', 67_000_000);
      expect(await build(env)).toMatchObject({ code: 0 });
      const [one] = await indexes();
      expect(one?.lists).toBeGreaterThanOrEqual(7);
      expect(one?.lists).toBeLessThan(20);
    });

    // The public copy has no deploy/cloud.
    it.skipIf(!existsSync(`${root}deploy/cloud/backup.sh`))(
      'is built and renewed the same by the admin of a cloud, who is no superuser and sees neither memory nor disk',
      async () => {
        await growTo(2 * FROM);
        await dropAll();
        const admin = `cloud_${randomBytes(4).toString('hex')}`;
        const secret = randomBytes(8).toString('hex');
        await fx.admin.execute(
          sql.raw(`create role ${admin} login nosuperuser bypassrls password '${secret}'`),
        );
        // As the migrate step leaves it, and it needs no more than `set role`.
        await fx.admin.execute(
          sql.raw(`grant onebrain_owner to ${admin} with inherit false, set true`),
        );
        // The two files where provision.sh installs them, and the VM's settings.
        const base = mkdtempSync(join(tmpdir(), 'onebrain-cloud-index-'));
        const etc = join(base, 'etc');
        mkdirSync(etc);
        copyFileSync(`${root}deploy/cloud/backup.sh`, join(base, 'backup.sh'));
        copyFileSync(
          `${root}deploy/selfhost/onebrain-search-index`,
          join(base, 'onebrain-search-index'),
        );
        const address = new URL(url(name));
        address.username = admin;
        address.password = secret;
        const unit = async (settings = '', command = 'search-index') => {
          writeFileSync(join(etc, 'postgres.env'), `DATABASE_URL=${address.href}\n${settings}`);
          const env = { ...process.env, ONEBRAIN_ROOT: join(base, 'srv'), ONEBRAIN_ETC: etc };
          Object.assign(env, { DATABASE_URL: '', ONEBRAIN_INDEX_FROM: String(FROM) });
          return run('bash', [join(base, 'backup.sh'), command], { env }).then(
            ({ stdout }) => ({ code: 0, said: stdout.trim(), log: '' }),
            ({ code, stdout, stderr }) => ({ code, said: stdout.trim(), log: stderr as string }),
          );
        };
        try {
          // An eighth of 120 MB is less than the smallest build takes, and 4 GB less than stay free.
          expect(await unit('ONEBRAIN_DATABASE_MEMORY=120MB\n')).toMatchObject({
            code: 1,
            said: 'The search index needs 0.0 GB of memory for 2,000 vectors, and a build may take 0.0 GB here.',
          });
          expect(await unit('ONEBRAIN_DATABASE_DISK=4GB\n')).toMatchObject({
            code: 1,
            said: expect.stringMatching(
              /^The search index needs 5\.0 GB of free disk for 2,000 vectors, and the database has 4\.[12] GB\.$/,
            ),
          });
          // The database's own switch is a superuser's to set.
          expect(await unit('ONEBRAIN_SEARCH_INDEX=off\n')).toMatchObject({
            code: 0,
            said: 'The search index is switched off.',
          });
          expect(await indexes()).toEqual([]);
          // Named neither, it goes by the server's own settings: an eighth of 4 times 128 MB.
          // A build that a deploy cancels is no failure of the unit, so nobody is alerted.
          expect(await stopped('cancel', () => unit())).toMatchObject(CANCELLED);
          expect(await indexes()).toEqual([]);
          // A build that fails takes away what it made, as this admin too.
          expect(await stopped('terminate', () => unit())).toMatchObject({
            code: 1,
            said: 'The search index could not be built. The lines above this one in the log say why.',
            log: expect.stringContaining('terminating connection'),
          });
          expect(await indexes()).toEqual([]);
          expect(await unit()).toEqual({
            code: 0,
            said: 'The search index is built: 2,000 vectors in 20 lists.',
            log: '',
          });
          expect(await indexes()).toEqual([{ name: LISTS_INDEX, valid: true, lists: 20 }]);
          expect(await searched()).toEqual({ found: true, lists: true });
          expect(await unit()).toMatchObject({ code: 0, said: 'The search index is up to date.' });
          // It may load what it does not own.
          await fx.admin.execute(sql`create extension if not exists pg_prewarm`);
          expect(await unit('', 'search-load')).toEqual(LOADED);
        } finally {
          rmSync(base, { recursive: true, force: true });
          await fx.admin.execute(sql.raw(`drop role ${admin}`));
        }
      },
    );

    // DEV-35179: once the index of everything is there, one of the memories and one of the files, which search
    // walks in its place. From here on 1,500 memories, and 500 vectors marked as those of files.
    describe('of memories and of files', () => {
      /** A run at `hour`, as on a server with more than the 2 million vectors they are built from. */
      const both = (hour: string, env: Record<string, string> = {}) =>
        build({ ONEBRAIN_PARTS_FROM: String(FROM), ...env }, at(hour));
      const WAITS = 'That waits for the next run from 05:00 to 07:00 UTC.';
      const NEW_OF_MEMORIES = 'chunk_embeddings_memory_lists_new';
      const STAYS =
        'The search index of everything is still there, until no search has walked it for 1 day.';
      const TAKEN =
        'The search index of everything: taken away, as memories and files have their own.';
      const OWN = 'The search index is not needed: memories and files have their own.';
      /** Takes the index of everything away at this run, whenever a search last walked it. */
      const atOnce = { ONEBRAIN_DROP_AFTER: '0 seconds' };
      const [ALL, OF_MEMORIES, OF_FILES] = [
        { name: LISTS_INDEX, valid: true, lists: 20 },
        { name: MEMORY_LISTS_INDEX, valid: true, lists: 15 },
        { name: FILE_LISTS_INDEX, valid: true, lists: 5 },
      ];
      const note = (index: string, vectors: number) =>
        fx.admin.execute(
          sql.raw(`comment on index ${index} is 'Built for ${vectors} vectors, most of fake'`),
        );
      beforeAll(async () => {
        await dropAll();
        await fx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(sql`
            update chunk_embeddings e set file_chunk = true from chunks c join memories m on m.id = c.owner_id
             where c.id = e.chunk_id and substring(m.dedupe_key from 3)::int > ${1.5 * FROM}`);
        });
      });

      it('leaves them for the night, as search has the index of everything by then', async () => {
        expect(await both('12')).toMatchObject({
          code: 0,
          said: [
            'The search index is built: 2,000 vectors in 20 lists.',
            `The search index of memories is due to be built: 1,500 vectors. ${WAITS}`,
            `The search index of files is due to be built: 500 vectors. ${WAITS}`,
          ].join(' '),
        });
        expect(await indexes()).toEqual([ALL]);
        expect(await searched()).toEqual({ found: true, lists: true });
      });

      it('says what alone is missing for them, at any hour, and builds none', async () => {
        const short = await memory('250000000', 70_000_000);
        const { code, said } = await both('12', short);
        expect(code).toBe(1);
        expect(said).toBe(
          ['memories needs 0.0 GB of memory for 1,500', 'files needs 0.0 GB of memory for 500']
            .map((of) => `The search index of ${of} vectors, and a build may take 0.0 GB here.`)
            .join(' '),
        );
        expect(await indexes()).toEqual([ALL]);
        // With the index of everything missing too, two of the three: the status holds 300 characters
        // (packages/domain/src/status.ts), and what one lacks the others do as well.
        await dropAll();
        const none = await both('12', short);
        expect(none).toMatchObject({
          code: 1,
          said: expect.stringMatching(/^The search index needs /),
        });
        expect(none.said.match(/needs/g)).toHaveLength(2);
        expect(await indexes()).toEqual([]);
        expect(await build()).toMatchObject({ code: 0 });
      });

      it('ends when a deploy cancels the first of them, and takes away what it made of either', async () => {
        for (const [how, answer] of [
          ['cancel', { code: 0, said: `The search index is up to date. ${CANCELLED.said}` }],
          [
            'terminate',
            {
              code: 1,
              said: 'The search index of memories could not be built. The lines above this one in the log say why.',
            },
          ],
        ] as const) {
          const release = await stall();
          const building = both('05');
          await started(async () => (await indexes()).some((one) => one.name === NEW_OF_MEMORIES));
          expect(await searched()).toEqual({ found: true, lists: true });
          await fx.admin.execute(sql`select ${sql.raw(`pg_${how}_backend`)}(pid) ${holdsLock}`);
          await release();
          expect(await building).toMatchObject(answer);
          expect((await indexes()).filter(({ valid }) => !valid)).toEqual([]);
          expect((await indexes()).some(({ name }) => name === MEMORY_LISTS_INDEX)).toBe(false);
        }
        await fx.admin.execute(sql.raw(`drop index if exists ${FILE_LISTS_INDEX}`));
      });

      it('leaves the index of another table that has the name of its build, when the build fails on it', async () => {
        const OLD_OF_MEMORIES = 'chunk_embeddings_memory_lists_old';
        const others = [NEW_OF_MEMORIES, OLD_OF_MEMORIES];
        await fx.admin.execute(sql`create table somebody_else (id int)`);
        // The build's role may drop them: it owns this table too.
        await fx.admin.execute(sql`alter table somebody_else owner to onebrain_owner`);
        for (const index of others) {
          await fx.admin.execute(sql.raw(`create index ${index} on somebody_else (id)`));
        }
        const { code, said, log } = await both('05');
        expect({ code, said }).toEqual({
          code: 1,
          said: 'The search index of memories could not be built. The lines above this one in the log say why.',
        });
        expect(log).toContain(`relation "${NEW_OF_MEMORIES}" already exists`);
        const left = await fx.admin.execute<{ name: string }>(sql`
          select indexrelid::regclass::text as name from pg_index
           where indrelid = 'somebody_else'::regclass order by name`);
        expect(left.map(({ name }) => name)).toEqual(others);
        expect(await indexes()).toEqual([ALL, OF_FILES]);
        await fx.admin.execute(sql`drop table somebody_else`);
        await fx.admin.execute(sql.raw(`drop index ${FILE_LISTS_INDEX}`));
      });

      it('builds both in the night, search walks them, and another run does nothing', async () => {
        expect(await both('05')).toMatchObject({
          code: 0,
          // No search has walked the new ones yet, so the one of everything stays.
          said: [
            'The search index of memories is built: 1,500 vectors in 15 lists.',
            'The search index of files is built: 500 vectors in 5 lists.',
            STAYS,
          ].join(' '),
        });
        expect(await indexes()).toEqual([ALL, OF_FILES, OF_MEMORIES]);
        expect(await searched()).toEqual({ found: true, lists: true });
        // Out of Postgres's own memory, as after a backup: that run leaves them there, and `load` brings both back.
        const parts = [MEMORY_LISTS_INDEX, FILE_LISTS_INDEX];
        for (const index of parts) await push(index);
        expect(await both('05')).toMatchObject({ code: 0, said: STAYS });
        for (const index of parts) expect((await held(index))?.held).toBe(0);
        expect(await load()).toEqual(LOADED);
        for (const index of parts) {
          const loaded = await held(index);
          expect(loaded?.pages).toBeGreaterThan(20);
          expect(loaded?.held).toBe(loaded?.pages);
        }
      });

      it('keeps the index of everything while a search walked it within a day, or none has walked the memories’', async () => {
        await note(LISTS_INDEX, 10);
        // Walked by the tests before these, and not renewed.
        expect(await both('05')).toMatchObject({ code: 0, said: STAYS });
        // No walk of either in the statistics, as after a reset, or where the version that runs walks neither.
        await fx.admin.execute(sql`select pg_stat_reset()`);
        expect(await both('05', atOnce)).toMatchObject({
          code: 0,
          said: expect.stringContaining('still there'),
        });
        expect(await indexes()).toEqual([ALL, OF_FILES, OF_MEMORIES]);
      });

      it('keeps it under the size, beside a part that is missing, and beside one of another model', async () => {
        await searched();
        expect(await build(atOnce, at('05'))).toMatchObject({
          code: 0,
          said: 'The search index is up to date.',
        });
        const other = 'Built for 1500 vectors, most of another';
        await fx.admin.execute(sql.raw(`comment on index ${MEMORY_LISTS_INDEX} is '${other}'`));
        // Its renewal cannot run, so what it holds stays another model's.
        const short = await memory('250000000', 70_000_000);
        const { said } = await both('05', { ...atOnce, ...short });
        expect(said).toContain('GB of memory for 1,500 vectors');
        expect((await indexes()).map(({ name }) => name)).toContain(LISTS_INDEX);
        await note(MEMORY_LISTS_INDEX, 1_500);
        await fx.admin.execute(sql.raw(`alter index ${FILE_LISTS_INDEX} rename to kept_aside`));
        expect(await both('12', atOnce)).toMatchObject({ code: 0 });
        expect((await indexes()).map(({ name }) => name)).toContain(LISTS_INDEX);
        await fx.admin.execute(sql.raw(`alter index kept_aside rename to ${FILE_LISTS_INDEX}`));
      });

      it.each([
        ['cancels it, as a deploy does', 'cancelled', 'as a deploy needs the table'],
        ['holds the table past every try', 'held', 'as the table was in use'],
      ])(
        'leaves search its lists when something %s, and takes the index away at the next run',
        async (_, how, why) => {
          // A transaction that read the table: the drop waits for it, with the index no longer valid.
          const db = createDb(url(name), { max: 1 });
          let release = () => {};
          let holding: Promise<unknown> = Promise.resolve();
          await new Promise<void>((read) => {
            holding = db.$client.begin(async (tx) => {
              await tx`select count(*) from chunk_embeddings`;
              read();
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            });
          });
          await searched();
          const running = both('05', atOnce);
          await started(async () => (await indexes()).some(({ valid }) => !valid));
          expect(await searched()).toEqual({ found: true, lists: true });
          if (how === 'cancelled') {
            // Between two tries nobody holds the lock: until a try was met.
            const cancel = () => fx.admin.execute(sql`select pg_cancel_backend(pid) ${holdsLock}`);
            while ((await cancel()).length === 0) await new Promise((done) => setTimeout(done, 20));
          }
          const answer = await running;
          expect(answer).toMatchObject({
            code: 0,
            said: `The search index of everything: not taken away, ${why}. The next run tries again.`,
          });
          release();
          await holding;
          await closeDb(db);
          expect(await both('05', atOnce)).toMatchObject({ code: 0, said: OWN });
          expect(await indexes()).toEqual([OF_FILES, OF_MEMORIES]);
          await fx.admin.execute(
            sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 20)`),
          );
          await note(LISTS_INDEX, 2_000);
        },
      );

      it('takes the index of everything away once, renews it no more and does not build it again', async () => {
        await fx.admin.execute(sql`select pg_stat_reset()`);
        await searched();
        // A day need not pass where no search has walked it since the statistics began.
        expect(await both('05')).toMatchObject({ code: 0, said: TAKEN });
        expect(await indexes()).toEqual([OF_FILES, OF_MEMORIES]);
        expect(await both('05')).toMatchObject({ code: 0, said: OWN });
        expect(await indexes()).toEqual([OF_FILES, OF_MEMORIES]);
        expect(await searched()).toEqual({ found: true, lists: true });
      });

      it('renews a part with the index of everything gone, and search walks lists all the while', async () => {
        // A third of what it holds now: due for more lists.
        await note(MEMORY_LISTS_INDEX, 500);
        const release = await stall();
        let ended = false;
        const building = both('05').finally(() => {
          ended = true;
        });
        await started(async () => (await indexes()).some((one) => one.name === NEW_OF_MEMORIES));
        const answers = [await searched()];
        const freed = release();
        while (!ended) answers.push(await searched());
        await freed;
        expect(await building).toMatchObject({
          code: 0,
          said: expect.stringContaining('The search index of memories is built'),
        });
        answers.push(await searched());
        expect(answers.filter(({ found, lists }) => !found || !lists)).toEqual([]);
        expect(await indexes()).toEqual([OF_FILES, OF_MEMORIES]);
      });

      it('renews one as soon as it would get a quarter more lists, in the night', async () => {
        // 1,875 memories get 19 lists, the first count over a quarter more than 15.
        await growTo(2 * FROM + 300);
        expect(await both('05')).toMatchObject({ said: expect.stringContaining('is not needed') });
        await growTo(2 * FROM + 375);
        expect(await both('12')).toMatchObject({
          code: 0,
          said: `The search index is not needed: memories and files have their own. The search index of memories is due to be renewed: 1,875 vectors. ${WAITS}`,
        });
        expect(await both('06')).toMatchObject({
          code: 0,
          said: expect.stringContaining(
            'The search index of memories is built: 1,875 vectors in 19 lists.',
          ),
        });
        expect(await indexes()).toEqual([OF_FILES, { ...OF_MEMORIES, lists: 19 }]);
      });

      it('leaves one as it is while the memory allows no more lists, until its vectors have doubled', async () => {
        // An eighth of 268 MB: 33.5 MB, for 14 lists at most.
        const short = await memory('250000000', 67_300_000);
        await note(MEMORY_LISTS_INDEX, 940);
        expect(await both('05', short)).toMatchObject({
          said: 'The search index is not needed: memories and files have their own.',
        });
        await note(MEMORY_LISTS_INDEX, 937);
        expect(await both('12', short)).toMatchObject({
          said: expect.stringContaining('The search index of memories is due to be renewed'),
        });
        await note(MEMORY_LISTS_INDEX, 1_875);
      });

      it('builds them at once for another model', async () => {
        await fx.admin.execute(sql`update chunk_embeddings set model_id = 'other, new'`);
        const { said } = await both('12');
        expect(said).toContain('The search index of memories is built');
        expect(said).toContain('The search index of files is built');
        await fx.admin.execute(sql`update chunk_embeddings set model_id = 'fake'`);
      });

      it('builds the one of everything first at `whole`, at any hour, and only then takes the parts’ away', async () => {
        await fx.admin.execute(
          sql.raw(`alter database ${name} set onebrain.search_index = 'whole'`),
        );
        // While it is built, search walks the two it had.
        const release = await stall();
        const building = both('12');
        await started();
        expect((await indexes()).map(({ name }) => name)).toEqual([
          NEW,
          FILE_LISTS_INDEX,
          MEMORY_LISTS_INDEX,
        ]);
        expect(await searched()).toEqual({ found: true, lists: true });
        await release();
        expect(await building).toMatchObject({
          code: 0,
          said: 'The search index is built: 2,375 vectors in 24 lists. The search indexes of memories and of files: taken away, as search walks the one of everything.',
        });
        expect(await indexes()).toEqual([{ ...ALL, lists: 24 }]);
        expect(await searched()).toEqual({ found: true, lists: true });
        expect(await both('05')).toMatchObject({
          code: 0,
          said: 'The search index is up to date.',
        });
        await fx.admin.execute(sql.raw(`alter database ${name} reset onebrain.search_index`));
      });

      it.each([
        { vectors: 100_000, lists: 1_000 },
        { vectors: 500_000, lists: 4_300 },
        { vectors: 1_300_000, lists: 4_334 },
        // A managed database's memory, where the build sees none: an eighth of it.
        { vectors: 1_300_001, lists: 4_306, memory: '32GB' },
      ])('takes $lists lists for $vectors memories', async ({ vectors, lists, memory }) => {
        const said = await asked({
          table: `part_${vectors}`,
          vectors,
          ...(memory && { memory }),
          // The index of everything stands for one that is up to date.
          before: `create index ${LISTS_INDEX} on chunk_embeddings (model_id);
            comment on index ${LISTS_INDEX} is 'Built for ${vectors} vectors, most of m'`,
          env: { ONEBRAIN_PARTS_FROM: '1', ONEBRAIN_INDEX_NOW: '1' },
        });
        expect(said).toContain(`with (lists = ${lists}) where file_chunk is not true;`);
      });
    });

    /** What Postgres logs of a build among `vectors` vectors of 3 numbers, which no build takes: it stops at the first. */
    async function asked(of: {
      table: string;
      vectors: number;
      memory?: string;
      before?: string;
      env?: Record<string, string>;
    }): Promise<string> {
      let said = '';
      await inDatabase(of.table, 'halfvec(3)', async (client) => {
        await client`do $$ begin
          create role a_cloud login nosuperuser in role postgres;
        exception when duplicate_object then null; end $$`;
        await client`insert into chunk_embeddings select 'm', '[1,2,3]' from generate_series(1, ${of.vectors}::int)`;
        if (of.before) await client.unsafe(of.before);
        const plenty =
          'mkdir -p /tmp/plenty && echo "MemAvailable: 64000000 kB" >/tmp/plenty/meminfo && echo max >/tmp/plenty/memory.max;';
        const { log } = await build(
          {
            PGDATABASE: of.table,
            ONEBRAIN_CGROUP: '/tmp/plenty',
            ONEBRAIN_MEMINFO: '/tmp/plenty/meminfo',
            ...(of.memory && { PGUSER: 'a_cloud', ONEBRAIN_DATABASE_MEMORY: of.memory }),
            ...of.env,
          },
          plenty,
        );
        expect(log).toContain('expected 1024 dimensions, not 3');
        said = (await run('docker', ['logs', container])).stderr;
        expect(
          await client`select 1 from pg_class where relname like 'chunk_embeddings%_new'`,
        ).toHaveLength(0);
      });
      return said;
    }

    it.each([
      { vectors: 100_000, lists: 1_000 },
      { vectors: 300_000, lists: 3_000 },
      { vectors: 1_300_000, lists: 3_000 },
      // A big server's size and memory, where the build sees neither: an eighth of it.
      { vectors: 2_200_000, lists: 2_958, memory: '16GB' },
    ])('takes $lists lists for $vectors vectors', async ({ vectors, lists, memory }) => {
      const said = await asked({ table: `lists_${vectors}`, vectors, ...(memory && { memory }) });
      expect(said).toContain(`with (lists = ${lists});`);
    });

    it('has nothing to do for a table that was emptied, with the index there and without', async () => {
      await inDatabase('emptied', 'halfvec(1024)', async (client) => {
        await client`insert into chunk_embeddings
          select 'm', array_fill(i::real, '{1024}')::halfvec(1024) from generate_series(1, 100) i`;
        const again = () => build({ PGDATABASE: 'emptied', ONEBRAIN_INDEX_FROM: '1' });
        expect(await again()).toMatchObject({ code: 0, said: expect.stringContaining('is built') });
        await client`delete from chunk_embeddings`;
        expect(await again()).toEqual({
          code: 0,
          said: 'The search index is up to date.',
          log: '',
        });
        await client.unsafe(`drop index ${LISTS_INDEX}`);
        expect(await again()).toEqual({
          code: 0,
          said: 'The search index is not needed yet: 0 vectors.',
          log: '',
        });
      });
    });
  },
);
