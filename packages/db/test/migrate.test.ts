import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQueue, QUEUES } from '@onebrain/core';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Db, runMigrations } from '../src/index.ts';
import {
  BESIDE_INDEXES,
  LOCK_SCHEDULE,
  type LockSchedule,
  retriesMigration,
  retryWaitMs,
  roleSetting,
  SEARCH_INDEX_LOCK,
  sqlFileOrder,
} from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const TABLES = [
  'access_changes',
  'access_new_nodes',
  'access_rule_hits',
  'access_rules',
  'activity_cursor',
  'activity_daily',
  'agent_address_past',
  'agent_addresses',
  'agent_board_visits',
  'agent_files',
  'agent_jobs',
  'agent_keys',
  'agent_message_words',
  'agent_messages',
  'agent_overlaps',
  'agent_pool_members',
  'agent_pool_tasks',
  'agent_pool_use',
  'agent_pools',
  'agent_sessions',
  'agent_talk_jobs',
  'agent_talk_marks',
  'agent_talks',
  'agent_wakes',
  'agent_webhooks',
  'audit_events',
  'board_codes',
  'board_sign_ins',
  'board_tokens',
  'chunk_embeddings',
  'chunks',
  'dream_runs',
  'embedding_settings',
  'erasures',
  'extractions',
  'file_blobs',
  'file_versions',
  'folder_map_entries',
  'folder_maps',
  'folder_profiles',
  'folder_reviewers',
  'forgotten_memories',
  'github_accounts',
  'grants',
  'group_members',
  'groups',
  'improvements',
  'invites',
  'item_usage',
  'loop_batches',
  'loop_locks',
  'loop_orphans',
  'loop_settings',
  'memories',
  'memory_access',
  'memory_count_fills',
  'memory_counts',
  'memory_evidence',
  'memory_links',
  'memory_routes',
  'memory_targets',
  'model_usage',
  'model_usage_days',
  'node_meta',
  'nodes',
  'oauth_clients',
  'oauth_codes',
  'oauth_refresh_tokens',
  'organization_members',
  'organizations',
  'principal_subjects',
  'principals',
  'quality_daily',
  'quality_samples',
  'readable_kept',
  'recompress_state',
  'skill_versions',
  'source_items',
  'transcripts_move_state',
  'usage_events',
  'verifier_calibrations',
  'ways_in_asked',
  'web_session_credentials',
  'web_sessions',
  'workspace_keys',
  'workspace_members',
  'workspaces',
];

/**
 * What a sql/ file does to a policy, a trigger, an index or row-level security without the helpers
 * in 00-deploy-helpers.sql. The helpers make policies and triggers at the end of the run, the last
 * statement per name winning, so a bare create, drop, alter, rename, enable or disable in between
 * is undone, or adds a policy next to the one it meant to replace. A helper's own statement is
 * skipped: `$ddl$` text right after a helper's name, or the `format('create ...` it is given.
 */
function bareStatements(sql: string): string[] {
  const text = sql
    .replace(/--.*$/gm, '')
    .replace(/(onebrain_deploy\.(?:policy|trigger|index)\([^;]*?)\$ddl\$[\s\S]*?\$ddl\$/gi, '$1')
    .replace(
      /onebrain_deploy\.(policy|trigger)\([^;]*?format\(\s*'create\s+(constraint\s+)?\1\b/gi,
      '',
    );
  return (
    text.match(
      /\b(create\s+(constraint\s+)?(policy|trigger)|(drop|alter)\s+(policy|trigger)|(enable|disable)\s+((always|replica)\s+)?trigger|create\s+(unique\s+)?index|row\s+level\s+security)\b/gi,
    ) ?? []
  );
}

describe('retriesMigration', () => {
  it('starts over after a lock wait that ran out (55P03) or a deadlock (40P01), and nothing else', () => {
    expect(retriesMigration({ code: '55P03' })).toBe(true);
    expect(retriesMigration({ code: '40P01' })).toBe(true);
    // Drizzle wraps the database's error (DrizzleQueryError).
    expect(retriesMigration({ message: 'Failed query', cause: { code: '55P03' } })).toBe(true);
    const others = [{ code: '40001' }, { code: '57014' }, { code: '42501' }, { code: 55 }, {}];
    expect(others.filter(retriesMigration)).toEqual([]);
    expect([null, undefined, '55P03', new Error('40P01')].filter(retriesMigration)).toEqual([]);
  });
});

// DEV-14240: a deploy may migrate while the old worker runs the loop, and a few tries 2 s apart can
// all lose their lock to it. So the step waits about 5 minutes in all before it gives up.
describe('retryWaitMs', () => {
  it('waits 2 s, doubling to 30 s, up to a fifth less at random: 4 to 5 minutes over every try', () => {
    const waits = (random: () => number) =>
      Array.from({ length: LOCK_SCHEDULE.attempts - 1 }, (_, i) =>
        retryWaitMs(LOCK_SCHEDULE, i + 1, random),
      );
    const steps = [2_000, 4_000, 8_000, 16_000, ...Array(9).fill(30_000)];
    expect(waits(() => 1)).toEqual(steps);
    expect(waits(() => 0)).toEqual(steps.map((step) => step * 0.8));
    const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
    expect(sum(waits(() => 1))).toBe(300_000);
    expect(sum(waits(() => 0))).toBe(240_000);
    // One lock wait still lasts no longer than this: what queues behind a try is in LOCK_SCHEDULE.
    expect(LOCK_SCHEDULE.timeoutMs).toBe(5_000);
    const short: LockSchedule = { timeoutMs: 1, attempts: 9, retryWaitMs: 50, maxRetryWaitMs: 300 };
    expect(Array.from({ length: 8 }, (_, i) => retryWaitMs(short, i + 1, () => 1))).toEqual([
      50, 100, 200, 300, 300, 300, 300, 300,
    ]);
  });
});

// Loop task 46: the sql/ files were sorted as text, so a file named 100- would run before 94-.
describe('sqlFileOrder', () => {
  it('runs 100- after 99-, and files with the same number in text order', () => {
    expect(
      sqlFileOrder(['99-y.sql', '100-x.sql', '94-a.sql', '99-b.sql', '01-a.sql', '9-z.sql']),
    ).toEqual(['01-a.sql', '9-z.sql', '94-a.sql', '99-b.sql', '99-y.sql', '100-x.sql']);
    expect(sqlFileOrder(['99-loop-unlock-order.sql', '99-loop-unlock-first-enabled.sql'])).toEqual([
      '99-loop-unlock-first-enabled.sql',
      '99-loop-unlock-order.sql',
    ]);
  });
});

describe('migrate', () => {
  let database: TestDatabase;
  let admin: Db;

  // Migrated by the step itself, never a copy of the run's template: the tests below read what a
  // migration of an empty database makes.
  beforeAll(async () => {
    database = await createTestDatabase({ migrate: true });
    admin = database.connect('admin');
  });
  afterAll(() => database?.drop());

  const sqlSource = fileURLToPath(new URL('../sql', import.meta.url));
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });
  // A copy of sql/ plus one file, so the hash is one this database has not stored. `extra` is
  // that file's SQL: it runs inside the transaction.
  const changedFolder = (extra = 'select 1;') => {
    const folder = mkdtempSync(join(tmpdir(), 'ob-sql-'));
    folders.push(folder);
    cpSync(sqlSource, folder, { recursive: true });
    writeFileSync(join(folder, '999-test.sql'), `${extra}\n-- ${Math.random()}\n`);
    return folder;
  };

  it('creates the four roles', async () => {
    const roles = await admin.$client`
      select rolname, rolcanlogin, rolbypassrls from pg_roles
      where rolname in ('onebrain_owner', 'onebrain_app', 'onebrain_worker', 'onebrain_loop')
      order by rolname`;
    expect(roles.map((r) => ({ ...r }))).toEqual([
      { rolname: 'onebrain_app', rolcanlogin: true, rolbypassrls: false },
      { rolname: 'onebrain_loop', rolcanlogin: true, rolbypassrls: false },
      { rolname: 'onebrain_owner', rolcanlogin: false, rolbypassrls: true },
      { rolname: 'onebrain_worker', rolcanlogin: true, rolbypassrls: false },
    ]);
  });

  it("adds the loop's columns to memories and improvements, all nullable", async () => {
    const columns = await admin.$client`
      select table_name || '.' || column_name as name, data_type, is_nullable
        from information_schema.columns
       where table_schema = 'public'
         and (table_name, column_name) in (('memories', 'kind'), ('memories', 'targeted_at'),
              ('improvements', 'private_to'), ('improvements', 'shared_by'))
       order by 1`;
    expect(columns.map((c) => ({ ...c }))).toEqual([
      { name: 'improvements.private_to', data_type: 'uuid', is_nullable: 'YES' },
      { name: 'improvements.shared_by', data_type: 'uuid', is_nullable: 'YES' },
      { name: 'memories.kind', data_type: 'text', is_nullable: 'YES' },
      { name: 'memories.targeted_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);
  });

  it("adds the web app's Stage 2 columns in one migration: ten ADD COLUMN statements, each nullable with no default", async () => {
    const file = readFileSync(
      new URL('../drizzle/0009_web_stage2_columns.sql', import.meta.url),
      'utf8',
    );
    const statements = file
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
    const added = statements.map((statement) => {
      const match = statement.match(
        /^ALTER TABLE "([a-z_]+)" ADD COLUMN "([a-z_]+)" (integer|uuid|text|timestamp with time zone);$/,
      );
      return match ? `${match[1]}.${match[2]}` : `not an ADD COLUMN: ${statement}`;
    });
    const expected = [
      'file_versions.size_bytes',
      'grants.created_by',
      'improvements.asked_by',
      'memories.decided_at',
      'memories.decided_by',
      'principals.description',
      'principals.timezone',
      'principals.title',
      'skill_versions.author_principal_id',
      'skill_versions.via',
    ];
    expect([...added].sort()).toEqual(expected);
    const columns = await admin.$client`
      select table_name || '.' || column_name as name, data_type, is_nullable, column_default
        from information_schema.columns
       where table_schema = 'public' and table_name || '.' || column_name in ${admin.$client(expected)}
       order by 1`;
    const column = (name: string, data_type: string) => ({
      name,
      data_type,
      is_nullable: 'YES',
      column_default: null,
    });
    expect(columns.map((c) => ({ ...c }))).toEqual([
      column('file_versions.size_bytes', 'integer'),
      column('grants.created_by', 'uuid'),
      column('improvements.asked_by', 'uuid'),
      column('memories.decided_at', 'timestamp with time zone'),
      column('memories.decided_by', 'uuid'),
      column('principals.description', 'text'),
      column('principals.timezone', 'text'),
      column('principals.title', 'text'),
      column('skill_versions.author_principal_id', 'uuid'),
      column('skill_versions.via', 'text'),
    ]);
    // No index and no constraint (a foreign key, a check, a unique) came with them.
    const attached = await admin.$client`
      select c.conname::text as name
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
       where c.conrelid::regclass::text || '.' || a.attname in ${admin.$client(expected)}
      union all
      select i.indexrelid::regclass::text
        from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid::regclass::text || '.' || a.attname in ${admin.$client(expected)}`;
    expect(attached.map((row) => row.name)).toEqual([]);
  });

  // DEV-15109 ended the API's statements after a minute. DEV-16067: the worker's and the loop's
  // ran without end, a transaction could sit idle for ever, and JIT compiled API statements for
  // longer than they ran.
  it('starts each role with its own limits: the API a minute and no JIT, the loop 2 minutes, the worker 10 (DEV-15109, DEV-16067)', async () => {
    const session = async (role: 'admin' | 'app' | 'worker' | 'loop') => {
      const [row] = await database.connect(role).$client`
        select current_setting('statement_timeout') as statement,
               current_setting('idle_in_transaction_session_timeout') as idle,
               current_setting('transaction_timeout') as transaction,
               current_setting('jit') as jit`;
      return { ...row };
    };
    const server = (await session('admin')).jit; // the worker and the loop keep the server's
    expect(await session('app')).toEqual({
      statement: '1min',
      idle: '1min',
      transaction: '0',
      jit: 'off',
    });
    expect(await session('loop')).toEqual({
      statement: '2min',
      idle: '5min',
      transaction: '0',
      jit: server,
    });
    expect(await session('worker')).toEqual({
      statement: '10min',
      idle: '5min',
      transaction: '0',
      jit: server,
    });
  });

  it('stores them on the roles, and never a transaction_timeout: a long job that keeps running statements is never cut (DEV-16067)', async () => {
    const rows = await admin.$client<{ rolname: string; setconfig: string[] }[]>`
      select r.rolname, s.setconfig
        from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
       where s.setdatabase = 0
         and r.rolname in ('onebrain_owner', 'onebrain_app', 'onebrain_worker', 'onebrain_loop')`;
    const stored = Object.fromEntries(rows.map((row) => [row.rolname, row.setconfig]));
    expect(stored.onebrain_app).toEqual(
      expect.arrayContaining([
        'statement_timeout=60s',
        'jit=off',
        'idle_in_transaction_session_timeout=60s',
      ]),
    );
    expect(stored.onebrain_loop).toEqual(
      expect.arrayContaining([
        'statement_timeout=2min',
        'idle_in_transaction_session_timeout=5min',
      ]),
    );
    expect(stored.onebrain_worker).toEqual(
      expect.arrayContaining([
        'statement_timeout=10min',
        'idle_in_transaction_session_timeout=5min',
      ]),
    );
    const cut = rows.flatMap((row) => row.setconfig.filter((s) => s.startsWith('transaction_')));
    expect(cut).toEqual([]);
  });

  it('creates pg_stat_statements, so the slow statements of every role can be read (DEV-16067)', async () => {
    const [extension] = await admin.$client`
      select extnamespace::regnamespace::text as schema
        from pg_extension where extname = 'pg_stat_statements'`;
    expect(extension?.schema).toBe('public');
  });

  it('runs its own statements under 20 minutes, its transactions idle under 5, and keeps its statements out of pg_stat_statements (DEV-16067)', async () => {
    const folder = changedFolder(`create table migrate_session_seen as
      select current_setting('statement_timeout') as statement,
             current_setting('idle_in_transaction_session_timeout') as idle,
             current_setting('pg_stat_statements.track_utility', true) as utility;`);
    await runMigrations(database.url, undefined, folder);
    try {
      const [seen] = await admin.$client`select * from migrate_session_seen`;
      expect({ ...seen }).toEqual({ statement: '20min', idle: '5min', utility: 'off' });
    } finally {
      await runMigrations(database.url); // the shipped files take the stored hash back
      await admin.$client`drop table migrate_session_seen`;
    }
  });

  it('lets a test connect as the loop role', async () => {
    const loop = database.connect('loop');
    const [who] = await loop.$client`select current_user as name`;
    expect(who?.name).toBe('onebrain_loop');
    expect(new URL(database.loopUrl).username).toBe('onebrain_loop');
  });

  it('creates exactly the core and loop tables, owned by onebrain_owner', async () => {
    const tables = await admin.$client`
      select tablename, tableowner from pg_tables where schemaname = 'public' order by tablename`;
    expect(tables.map((t) => t.tablename)).toEqual(TABLES);
    expect(new Set(tables.map((t) => t.tableowner))).toEqual(new Set(['onebrain_owner']));
  });

  it('creates pg-boss and the thirty-seven queues as onebrain_owner', async () => {
    const [schema] = await admin.$client`
      select nspowner::regrole::text as owner from pg_namespace where nspname = 'pgboss'`;
    expect(schema?.owner).toBe('onebrain_owner');
    const queues = await admin.$client`select name from pgboss.queue order by name`;
    expect(queues.map((q) => q.name)).toEqual([
      'access-apply',
      'access-check',
      'activity-rollup',
      'audit-anchor',
      'chunk',
      'chunk-context',
      'digest-email',
      'dream-folder',
      'dream-tick',
      'erasure',
      'folder-profiles',
      'key-revoke',
      'loop-batch',
      'loop-extract',
      'loop-merge',
      'loop-propose',
      'loop-run',
      'loop-settle',
      'loop-source',
      'loop-summarize',
      'loop-tick',
      'memory-counts',
      'memory-verify',
      'message-check',
      'message-check-board',
      'message-check-older',
      'message-summary',
      'message-summary-tick',
      'message-wake',
      'originals-sweep',
      'purge-deleted',
      'quality-judge',
      'quality-rollup',
      'rebuild-index',
      'recompress',
      'transcript-expire',
      'transcripts-move',
      'transcripts-sweep',
      'usage-rollup',
      'verifier-calibrate',
      'words-settle',
      'workspace-delete',
    ]);
  });

  it('gives the chunk queue an hour per batch, the verifier calibration an hour, a workspace delete 20 minutes and the others 15 minutes, each two retries', async () => {
    // pg-boss bounds a fetched batch by its longest expiry and fails the whole batch on a timeout,
    // and the worker fetches 20 chunk jobs at a time.
    const queues = await admin.$client`
      select name, policy, expire_seconds, retry_limit, retry_delay, retry_backoff
      from pgboss.queue order by name`;
    const row = (name: string, policy: string, expire_seconds = 900) => ({
      name,
      policy,
      expire_seconds,
      retry_limit: 2,
      retry_delay: 30,
      retry_backoff: true,
    });
    expect(queues.map((q) => ({ ...q }))).toEqual([
      row('access-apply', 'short'),
      row('access-check', 'short'),
      row('activity-rollup', 'standard'),
      row('audit-anchor', 'standard'),
      row('chunk', 'short', 3600),
      row('chunk-context', 'standard'),
      row('digest-email', 'standard'),
      row('dream-folder', 'standard'),
      row('dream-tick', 'standard'),
      row('erasure', 'standard'),
      row('folder-profiles', 'short'),
      row('key-revoke', 'standard'),
      row('loop-batch', 'standard'),
      row('loop-extract', 'short'),
      row('loop-merge', 'short'),
      row('loop-propose', 'short'),
      row('loop-run', 'standard'),
      row('loop-settle', 'standard'),
      row('loop-source', 'short'),
      row('loop-summarize', 'short'),
      row('loop-tick', 'standard'),
      row('memory-counts', 'exclusive'),
      row('memory-verify', 'short'),
      row('message-check', 'short'),
      row('message-check-board', 'exclusive'),
      row('message-check-older', 'short'),
      row('message-summary', 'short'),
      row('message-summary-tick', 'exclusive'),
      row('message-wake', 'exclusive'),
      row('originals-sweep', 'standard'),
      row('purge-deleted', 'standard'),
      row('quality-judge', 'standard'),
      row('quality-rollup', 'standard'),
      row('rebuild-index', 'standard'),
      row('recompress', 'exclusive'),
      row('transcript-expire', 'standard'),
      row('transcripts-move', 'exclusive'),
      row('transcripts-sweep', 'standard'),
      row('usage-rollup', 'standard'),
      row('verifier-calibrate', 'short', 3600),
      row('words-settle', 'exclusive'),
      row('workspace-delete', 'exclusive', 1200),
    ]);
  });

  it('can run again on the same database, twice at the same moment', async () => {
    await expect(runMigrations(database.url)).resolves.toBeUndefined();
    // Without the indexes that the step builds beside writes: with them there both runs had
    // nothing to build, and this passed while one of two real runs lost a deadlock (DEV-38286).
    await admin.$client.unsafe(`drop index ${BESIDE_INDEXES.map(({ name }) => name).join(', ')}`);
    await expect(
      Promise.all([runMigrations(database.url), runMigrations(database.url)]),
    ).resolves.toEqual([undefined, undefined]);
  });

  describe('the sql/ files and their stored hash', () => {
    const storedHash = async () =>
      (await admin.$client`select hash from onebrain_deploy.sql_files`).map((row) => row.hash);
    const transactionRuns = (logged: { mock: { calls: unknown[][] } }) =>
      logged.mock.calls.filter(([line]) => String(line).includes('not running them again'));
    const quick = { timeoutMs: 200, attempts: 2, retryWaitMs: 50, maxRetryWaitMs: 50 };

    it('takes no lock on any table when the files are the ones the database has', async () => {
      await runMigrations(database.url); // makes sure the hash of sql/ is stored
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      // An uncommitted insert into a table with policies: row exclusive, which making a policy on
      // it (access exclusive) waits for.
      const holder = postgres(database.url, { max: 1, onnotice: () => {} });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((inserted) => {
        held = holder.begin(async (sql) => {
          await sql`insert into organizations (name) values ('uncommitted')`;
          inserted();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      try {
        await expect(runMigrations(database.url, quick)).resolves.toBeUndefined();
        expect(transactionRuns(logged)).toHaveLength(1);
        // A changed file that changes a policy of that table needs the lock, and gives up on it.
        const changedPolicy = changedFolder(`select onebrain_deploy.policy('organizations',
          'organizations_app', $ddl$create policy organizations_app on organizations for select
          to onebrain_app using (false)$ddl$);`);
        await expect(runMigrations(database.url, quick, changedPolicy)).rejects.toMatchObject({
          code: '55P03',
        });
      } finally {
        release();
        await held;
        await holder.end({ timeout: 5 });
        logged.mockRestore();
      }
    });

    it('cancels a search index that is being built when a change of its table waits for it', async () => {
      // As onebrain-search-index holds them while it builds: its lock, and the table's.
      const builder = postgres(database.url, { max: 1, onnotice: () => {} });
      let started = () => {};
      const locked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const building = builder
        .begin(async (sql) => {
          await sql`select pg_advisory_xact_lock(${SEARCH_INDEX_LOCK})`;
          await sql`lock table chunk_embeddings in share update exclusive mode`;
          started();
          await sql`select pg_sleep(600)`;
        })
        .catch((error: { code?: string }) => error.code);
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await locked;
        const changed = changedFolder(`select onebrain_deploy.policy('chunk_embeddings',
          'chunk_embeddings_app', $ddl$create policy chunk_embeddings_app on chunk_embeddings
          for select to onebrain_app using (false)$ddl$);`);
        await runMigrations(database.url, quick, changed);
        expect(await building).toBe('57014');
      } finally {
        logged.mockRestore();
        await builder.end({ timeout: 5 });
      }
      await runMigrations(database.url);
    });

    it('runs the transaction again for a changed file, and stores the new hash', async () => {
      const [before] = await storedHash();
      const folder = changedFolder('create table if not exists hash_marker (id int);');
      await runMigrations(database.url, undefined, folder);
      const [after] = await storedHash();
      expect(after).toMatch(/^[0-9a-f]{64}$/);
      expect(after).not.toBe(before);
      const [marker] = await admin.$client`select to_regclass('hash_marker') as name`;
      expect(marker?.name).toBe('hash_marker');
      // And once more with the same files: skipped.
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runMigrations(database.url, undefined, folder);
        expect(transactionRuns(logged)).toHaveLength(1);
      } finally {
        logged.mockRestore();
      }
      expect(await storedHash()).toEqual([after]);
      // The shipped files differ from the changed folder, so they run and take the hash back.
      await runMigrations(database.url);
      expect(await storedHash()).toEqual([before]);
      await admin.$client`drop table hash_marker`;
    });

    it('stores no hash when a file fails inside the transaction', async () => {
      const [before] = await storedHash();
      const folder = changedFolder('create table hash_marker_2 (id int); select 1 / 0;');
      await expect(runMigrations(database.url, undefined, folder)).rejects.toMatchObject({
        code: '22012',
      });
      expect(await storedHash()).toEqual([before]);
      const [marker] = await admin.$client`select to_regclass('hash_marker_2') as name`;
      expect(marker?.name).toBeNull();
    });
  });

  // DEV-14240: a re-run of the sql/ files took an access exclusive lock on every table (row-level
  // security, then every policy and trigger made again) and a share lock for every index, while
  // the old worker kept writing, and lost every deadlock to it.
  describe('a re-run of the sql/ files', () => {
    // What each logged run made or dropped, by name.
    const ran = (logged: { mock: { calls: unknown[][] } }) =>
      logged.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('Ran the sql/ files'))
        .map((line) => {
          const { made, policiesAndTriggersMade } = JSON.parse(line);
          expect(made).toHaveLength(policiesAndTriggersMade);
          return made as string[];
        });

    it('takes no lock that a write waits for, on memories or any other table, when nothing in them changed', async () => {
      await runMigrations(database.url);
      const tables = await admin.$client`
        select tablename from pg_tables where schemaname = 'public' order by tablename`;
      expect(tables.map((t) => t.tablename)).toContain('memories');
      // Row exclusive is what an insert, an update or a delete holds until it commits. Every lock
      // that enabling row-level security, making a policy, a trigger or an index takes waits for it.
      const holder = postgres(database.url, { max: 1, onnotice: () => {} });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((locked) => {
        held = holder.begin(async (sql) => {
          await sql.unsafe(
            `lock table ${tables.map((t) => t.tablename).join(', ')} in row exclusive mode`,
          );
          locked();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        // One try with a short lock wait: any lock that conflicts fails the run with 55P03.
        const once = { timeoutMs: 200, attempts: 1, retryWaitMs: 50, maxRetryWaitMs: 50 };
        await expect(runMigrations(database.url, once, changedFolder())).resolves.toBeUndefined();
        expect(ran(logged)).toEqual([[]]);
      } finally {
        release();
        await held;
        await holder.end({ timeout: 5 });
        logged.mockRestore();
      }
    });

    it('makes a policy again only when its last statement changed, or someone changed it by hand', async () => {
      const state = async () => {
        const [row] = await admin.$client`
          select p.oid::int as policy, pg_get_expr(p.polqual, p.polrelid) as qual,
                 (select t.oid::int from pg_trigger t where t.tgrelid = p.polrelid
                     and t.tgname = 'memories_keep_forgotten') as trigger
            from pg_policy p
           where p.polrelid = 'memories'::regclass and p.polname = 'memories_app'`;
        return { ...row };
      };
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      // How many policies and triggers a run with these files made.
      const made = async (folder?: string) => {
        logged.mockClear();
        await runMigrations(database.url, undefined, folder);
        return ran(logged);
      };
      try {
        await runMigrations(database.url);
        const before = await state();
        expect(before.qual).toContain('readable_node_ids');
        const memoriesApp = [['policy memories_app on memories']];
        // 02, 30 and 32 each state memories_app: only the last counts, and it has not changed.
        expect(await made(changedFolder())).toEqual([[]]);
        expect(await state()).toEqual(before);
        // Changed by hand: the next run makes it again from its statement, and nothing else.
        await admin.$client`alter policy memories_app on memories using (true)`;
        expect(await made(changedFolder())).toEqual(memoriesApp);
        const repaired = await state();
        expect(repaired.qual).toBe(before.qual);
        expect(repaired.policy).not.toBe(before.policy);
        expect(repaired.trigger).toBe(before.trigger);
        // A later file that states it again, differently: its statement wins.
        const restated =
          changedFolder(`select onebrain_deploy.policy('memories', 'memories_app', $ddl$
            create policy memories_app on memories for select to onebrain_app using (false)
          $ddl$);`);
        expect(await made(restated)).toEqual(memoriesApp);
        expect((await state()).qual).toBe('false');
        // And the shipped files make the shipped one again.
        expect(await made()).toEqual(memoriesApp);
        expect((await state()).qual).toBe(before.qual);
      } finally {
        logged.mockRestore();
      }
    });

    it('ends right in one run for a definition that differs in the database, in the file, or in neither', async () => {
      const policies = async () => {
        const rows = await admin.$client`
          select p.polname::text as name, p.oid::int as oid, pg_get_expr(p.polqual, p.polrelid) as qual
            from pg_policy p
           where p.polname in ('chunks_app', 'memories_app', 'organizations_app')`;
        return Object.fromEntries(rows.map((row) => [row.name, { oid: row.oid, qual: row.qual }]));
      };
      const trigger = async () => {
        const [row] = await admin.$client`
          select oid::int as oid, tgenabled::text as enabled from pg_trigger
           where tgrelid = 'memories'::regclass and tgname = 'memories_write_update'`;
        return { ...row };
      };
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runMigrations(database.url);
        const [before, enabled] = [await policies(), await trigger()];
        // Only in the database: somebody changed one by hand, dropped one and disabled a trigger.
        await admin.$client`alter policy chunks_app on chunks using (true)`;
        await admin.$client`drop policy organizations_app on organizations`;
        await admin.$client`alter table memories disable trigger memories_write_update`;
        // Only in the files: one states a policy anew, and one the database never had.
        const folder = changedFolder(`
          select onebrain_deploy.policy('organizations', 'organizations_new', $ddl$
            create policy organizations_new on organizations for select to onebrain_app using (false)
          $ddl$);
          select onebrain_deploy.policy('invites', 'invites_app', $ddl$
            create policy invites_app on invites for select to onebrain_app using (false)
          $ddl$);`);
        logged.mockClear();
        await runMigrations(database.url, undefined, folder);
        const [made] = ran(logged);
        expect([...(made ?? [])].sort()).toEqual([
          'policy chunks_app on chunks',
          'policy invites_app on invites',
          'policy organizations_app on organizations',
          'policy organizations_new on organizations',
          'trigger memories_write_update on memories',
        ]);
        const after = await policies();
        expect(after.chunks_app?.qual).toBe(before.chunks_app?.qual);
        expect(after.organizations_app?.qual).toBe(before.organizations_app?.qual);
        expect((await trigger()).enabled).toBe(enabled.enabled);
        // In neither: the very policy that was there.
        expect(after.memories_app).toEqual(before.memories_app);
        const quals = await admin.$client`
          select pg_get_expr(polqual, polrelid) as qual from pg_policy
           where polname in ('invites_app', 'organizations_new')`;
        expect(quals.map((row) => row.qual)).toEqual(['false', 'false']);
        const [left] = await admin.$client`
          select count(*)::int as n from onebrain_deploy.pending_definitions`;
        expect(left?.n).toBe(0);
      } finally {
        logged.mockRestore();
        await admin.$client`drop policy if exists organizations_new on organizations`;
        await runMigrations(database.url);
      }
    });

    it('locks no table for what changed until everything that did not is compared (DEV-32609)', async () => {
      // A changed policy on memories used to be made first, and its lock then stayed while some 180
      // unchanged definitions were compared: every read of memories waited for seconds. Here the
      // comparison of a later, unchanged policy waits for a table a request holds, and memories
      // must still be readable.
      const probe = `select onebrain_deploy.policy('lock_probe', 'lock_probe_app', $ddl$
        create policy lock_probe_app on lock_probe for select to onebrain_app using (false)
      $ddl$);`;
      const probed = async () => {
        const [row] = await admin.$client`
          select oid::int as oid from pg_policy where polname = 'lock_probe_app'`;
        return row?.oid as number;
      };
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const holder = postgres(database.url, { max: 1, onnotice: () => {} });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      let migrated: Promise<void> = Promise.resolve();
      try {
        await admin.$client`create table lock_probe (id integer)`;
        await admin.$client`alter table lock_probe owner to onebrain_owner`;
        await runMigrations(database.url, undefined, changedFolder(probe));
        const before = await probed();
        const folder = changedFolder(`
          select onebrain_deploy.policy('memories', 'memories_app', $ddl$
            create policy memories_app on memories for select to onebrain_app using (false)
          $ddl$);
          ${probe}`);
        await new Promise<void>((locked) => {
          held = holder.begin(async (sql) => {
            await sql.unsafe('lock table lock_probe in access exclusive mode');
            locked();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          });
        });
        logged.mockClear();
        const patient = { timeoutMs: 25_000, attempts: 1, retryWaitMs: 50, maxRetryWaitMs: 50 };
        migrated = runMigrations(database.url, patient, folder);
        migrated.catch(() => {});
        await vi.waitFor(
          async () => {
            const waits = await admin.$client`
              select 1 from pg_locks where relation = 'lock_probe'::regclass and not granted`;
            expect(waits).toHaveLength(1);
          },
          { timeout: 20_000, interval: 20 },
        );
        // pg_locks is the whole server's, and copies of the run's template share the ids of
        // their tables: only this database's.
        const locks = await admin.$client`
          select mode from pg_locks
           where relation in ('memories'::regclass, 'chunks'::regclass) and granted
             and mode in ('AccessExclusiveLock', 'ShareRowExclusiveLock')
             and database = (select oid from pg_database where datname = current_database())`;
        expect(locks).toEqual([]);
        release();
        await migrated;
        expect(ran(logged)).toEqual([['policy memories_app on memories']]);
        expect(await probed()).toBe(before);
      } finally {
        release();
        await held;
        await migrated.catch(() => {});
        await holder.end({ timeout: 5 });
        logged.mockRestore();
        await admin.$client`drop table if exists lock_probe`;
        await runMigrations(database.url);
      }
    });

    it('lets a request read both changed tables, whichever it read first, and then makes both (DEV-32609)', async () => {
      // The step used to keep the first table locked while it waited for the second. A request that
      // had read the second and came to the first was a deadlock: Postgres killed it, or the step.
      const both = ['policy memories_app on memories', 'policy chunks_app on chunks'];
      const changed = changedFolder(`
        select onebrain_deploy.policy('memories', 'memories_app', $ddl$
          create policy memories_app on memories for select to onebrain_app using (false)
        $ddl$);
        select onebrain_deploy.policy('chunks', 'chunks_app', $ddl$
          create policy chunks_app on chunks for select to onebrain_app using (false)
        $ddl$);`);
      const once = { timeoutMs: 20_000, attempts: 1, retryWaitMs: 50, maxRetryWaitMs: 50 };
      const requests = postgres(database.appUrl, { max: 2, onnotice: () => {} });
      const request = <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
        requests.begin(async (tx) => {
          await tx`select set_config('app.workspace_id', gen_random_uuid()::text, true),
            set_config('app.principal_id', gen_random_uuid()::text, true),
            set_config('app.acts_as', gen_random_uuid()::text, true)`;
          return run(tx);
        });
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      let migrated: Promise<void> = Promise.resolve();
      try {
        await runMigrations(database.url);
        // There with the changed files, and back with the shipped ones: both change both tables.
        for (const [first, second, folder] of [
          ['chunks', 'memories', changed],
          ['memories', 'chunks', undefined],
        ] as const) {
          logged.mockClear();
          await request(async (tx) => {
            await tx.unsafe(`select count(*) from ${first}`);
            migrated = runMigrations(database.url, once, folder);
            migrated.catch(() => {});
            await vi.waitFor(
              async () => {
                const waits = await admin.$client`
                  select 1 from pg_locks where relation = ${first}::regclass and not granted
                     and database = (select oid from pg_database where datname = current_database())`;
                expect(waits).toHaveLength(1);
              },
              { timeout: 20_000, interval: 10 },
            );
            // Somebody else reads the other table while the step waits for this one...
            await request(async (other) => {
              await other`set local lock_timeout = '5s'`;
              await other.unsafe(`select count(*) from ${second}`);
            });
            // ...and so does the request that keeps it waiting.
            await tx.unsafe(`select count(*) from ${second}`);
          });
          await migrated;
          expect(ran(logged)).toEqual([both]);
        }
      } finally {
        await migrated.catch(() => {});
        await requests.end({ timeout: 5 });
        logged.mockRestore();
        await runMigrations(database.url);
      }
    });

    it('makes a noted statement under the lock_timeout in effect where its file stated it', async () => {
      // 102-node-parent-guard.sql gives its triggers 3 seconds. Here a file gives a changed policy
      // 300 ms while the run's own wait is 20 s: the write below holds it up, and the run gives up
      // after the file's 300 ms.
      const holder = postgres(database.url, { max: 1, onnotice: () => {} });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((locked) => {
        held = holder.begin(async (sql) => {
          await sql.unsafe('lock table organizations in row exclusive mode');
          locked();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const folder = changedFolder(`
          select set_config('onebrain.before', current_setting('lock_timeout'), true);
          select set_config('lock_timeout', '300ms', true);
          select onebrain_deploy.policy('organizations', 'organizations_app', $ddl$
            create policy organizations_app on organizations for select to onebrain_app
              using (false)
          $ddl$);
          select set_config('lock_timeout', current_setting('onebrain.before'), true);`);
        const started = Date.now();
        const slow = { timeoutMs: 20_000, attempts: 1, retryWaitMs: 50, maxRetryWaitMs: 50 };
        await expect(runMigrations(database.url, slow, folder)).rejects.toMatchObject({
          code: '55P03',
        });
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        release();
        await held;
        await holder.end({ timeout: 5 });
        logged.mockRestore();
      }
    });

    it('refuses a statement that makes something else than it names', async () => {
      await expect(
        admin.$client.unsafe(`select onebrain_deploy.policy('memories', 'memories_x',
          'create policy memories_y on memories for select to onebrain_app using (false)')`),
      ).rejects.toThrow(/made no policy of that name/);
      await expect(
        admin.$client.unsafe(
          `select onebrain_deploy.index('create index memories_x_idx on memories (id)')`,
        ),
      ).rejects.toThrow(/Not a create index if not exists/);
      // `on public.memories` is not how Postgres prints the table, so the statement could never be
      // compared and would be made again on every deploy: refused where the file states it.
      await expect(
        admin.$client.unsafe(`select onebrain_deploy.policy('memories', 'memories_x',
          'create policy memories_x on public.memories for select to onebrain_app using (false)')`),
      ).rejects.toThrow(/policy memories_x must name its table as "on memories"/);
      await expect(
        admin.$client.unsafe(`select onebrain_deploy.trigger('memories', 'memories_x',
          'create trigger memories_x before update on public.memories
             for each row execute function loop_keep_memory_place()')`),
      ).rejects.toThrow(/trigger memories_x must name its table as "on memories"/);
      await expect(
        runMigrations(
          database.url,
          undefined,
          changedFolder(`select onebrain_deploy.policy('memories', 'memories_x', $ddl$
            create policy memories_x on public.memories for select to onebrain_app using (false)
          $ddl$);`),
        ),
      ).rejects.toThrow(/must name its table as "on memories"/);
      await expect(
        admin.$client.unsafe(`select onebrain_deploy.drop('index', 'memories', 'memories_x')`),
      ).rejects.toThrow(/Not a policy or a trigger: index/);
      const [left] = await admin.$client`
        select to_regclass('memories_x_idx') as index,
               (select count(*)::int from pg_policy
                 where polname in ('memories_x', 'memories_y')) as policies,
               (select count(*)::int from pg_trigger where tgname = 'memories_x') as triggers`;
      expect({ ...left }).toEqual({ index: null, policies: 0, triggers: 0 });
    });

    // DEV-14240 review: policies and triggers are made at the end, the last statement per name
    // winning, so whatever a later file did to one bare in between was undone or added to.
    it('makes every policy, trigger, index and row-level security through 00-deploy-helpers.sql', () => {
      const bare: string[] = [];
      for (const file of readdirSync(sqlSource).filter((name) => name.endsWith('.sql'))) {
        if (file === '00-deploy-helpers.sql') continue;
        for (const what of bareStatements(readFileSync(join(sqlSource, file), 'utf8'))) {
          bare.push(`${file}: ${what}`);
        }
      }
      expect(bare).toEqual([]);
    });

    it('refuses a bare alter, rename, enable, disable or drop of a policy or trigger, also in a do block', () => {
      const refused = [
        // Undone at the end: the earlier file's statement makes the policy again.
        'alter policy organizations_app on organizations using (false);',
        // Both policies at the end, and permissive policies add up.
        'alter policy organizations_app on organizations rename to organizations_read;',
        'alter trigger memories_write_update on memories rename to memories_write;',
        // Enabled again at the end.
        'alter table memories disable trigger memories_write_update;',
        'ALTER TABLE memories DISABLE TRIGGER ALL;',
        'alter table memories enable always trigger memories_write_update;',
        'alter table memories enable replica trigger memories_write_update;',
        // Made again at the end: $ddl$ text is a helper's statement only right after the helper.
        'do $ddl$ begin drop policy organizations_app on organizations; end $ddl$;',
        "do $ddl$ begin execute 'drop trigger memories_write_update on memories'; end $ddl$;",
        `do $$ begin perform onebrain_deploy.policy('a', 'b', format('create policy %I on %I', 'b', 'a'));
           drop policy organizations_app on organizations; end $$;`,
      ];
      expect(refused.filter((sql) => bareStatements(sql).length === 0)).toEqual([]);
      const allowed = [
        "select onebrain_deploy.drop('policy', 'organizations', 'organizations_app');",
        "select onebrain_deploy.drop('trigger', 'memories', 'memories_write_update');",
        `select onebrain_deploy.policy('organizations', 'organizations_read', $ddl$
           create policy organizations_read on organizations for select to onebrain_app using (false)
         $ddl$);`,
        `select onebrain_deploy.trigger('memories', 'memories_x', $ddl$
           create trigger memories_x before update on memories for each row execute function f()
         $ddl$);`,
        'select onebrain_deploy.apply_definitions();',
      ];
      expect(allowed.flatMap(bareStatements)).toEqual([]);
    });

    // What a bare drop, rename or disable meant to do, done through drop(): the end state is the
    // one running the files in turn makes, as on main before DEV-14240.
    it('lets a later file drop or rename a policy or trigger through drop(), the last statement per name winning', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const made = async (folder?: string) => {
        logged.mockClear();
        await runMigrations(database.url, undefined, folder);
        return ran(logged);
      };
      const named = async () =>
        (
          await admin.$client`
            select polname::text as name from pg_policy
             where polrelid = 'organizations'::regclass
               and polname in ('organizations_app', 'organizations_read')
            union all
            select tgname::text from pg_trigger
             where tgrelid = 'memories'::regclass and tgname = 'memories_write_update'
            order by 1`
        ).map((row) => row.name as string);
      try {
        await runMigrations(database.url);
        expect(await named()).toEqual(['memories_write_update', 'organizations_app']);
        // A rename: the old name dropped, the new one stated. One policy at the end, not two.
        const renamed = changedFolder(`
          select onebrain_deploy.drop('policy', 'organizations', 'organizations_app');
          select onebrain_deploy.policy('organizations', 'organizations_read', $ddl$
            create policy organizations_read on organizations for select to onebrain_app
              using (id in (select organization_id from organization_members))
          $ddl$);
          select onebrain_deploy.drop('trigger', 'memories', 'memories_write_update');`);
        expect(await made(renamed)).toEqual([
          [
            'policy organizations_app on organizations',
            'trigger memories_write_update on memories',
            'policy organizations_read on organizations',
          ],
        ]);
        expect(await named()).toEqual(['organizations_read']);
        // A drop and then a statement for the same name: the statement wins. And the other way.
        // The trigger's drop stays in the files, or 30-access.sql's statement makes it again.
        const restated = changedFolder(`
          select onebrain_deploy.drop('policy', 'organizations', 'organizations_read');
          select onebrain_deploy.policy('organizations', 'organizations_read', $ddl$
            create policy organizations_read on organizations for select to onebrain_app
              using (false)
          $ddl$);
          select onebrain_deploy.drop('policy', 'organizations', 'organizations_app');
          select onebrain_deploy.drop('trigger', 'memories', 'memories_write_update');`);
        expect(await made(restated)).toEqual([['policy organizations_read on organizations']]);
        expect(await named()).toEqual(['organizations_read']);
        const [read] = await admin.$client`
          select pg_get_expr(polqual, polrelid) as qual from pg_policy
           where polrelid = 'organizations'::regclass and polname = 'organizations_read'`;
        expect(read?.qual).toBe('false');
        // The shipped files make what is missing again; the extra policy goes through drop().
        const back = changedFolder(
          `select onebrain_deploy.drop('policy', 'organizations', 'organizations_read');`,
        );
        expect(await made(back)).toEqual([
          [
            'policy organizations_app on organizations',
            'trigger memories_write_update on memories',
            'policy organizations_read on organizations',
          ],
        ]);
        expect(await named()).toEqual(['memories_write_update', 'organizations_app']);
        expect(await made()).toEqual([[]]);
      } finally {
        logged.mockRestore();
      }
    });

    // DEV-14240 review: the old policy is there until the end of the run, so a file that states it
    // again without a function and then drops the function failed with 2BP01.
    it('lets a file make what was noted so far with apply_definitions() before it drops what the old policy used', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const policy = (using: string) => `
        select onebrain_deploy.policy('organizations', 'organizations_test', $ddl$
          create policy organizations_test on organizations for select to onebrain_app
            using (${using})
        $ddl$);`;
      const qual = async () =>
        (
          await admin.$client`
            select pg_get_expr(polqual, polrelid) as qual from pg_policy
             where polrelid = 'organizations'::regclass and polname = 'organizations_test'`
        ).map((row) => row.qual as string);
      try {
        await runMigrations(
          database.url,
          undefined,
          changedFolder(`
            create or replace function test_visible() returns boolean
              language sql stable as 'select true';
            ${policy('test_visible()')}`),
        );
        expect(await qual()).toEqual(['test_visible()']);
        // Stated without the function, which is then dropped: the policy there still uses it.
        await expect(
          runMigrations(
            database.url,
            undefined,
            changedFolder(`${policy('false')} drop function test_visible();`),
          ),
        ).rejects.toMatchObject({ code: '2BP01' });
        expect(await qual()).toEqual(['test_visible()']);
        // Made first, the drop goes through, and a later step sees the new policy.
        logged.mockClear();
        await runMigrations(
          database.url,
          undefined,
          changedFolder(`${policy('false')}
            select onebrain_deploy.apply_definitions();
            drop function test_visible();
            do $$ begin
              if (select pg_get_expr(polqual, polrelid) from pg_policy
                   where polname = 'organizations_test') is distinct from 'false' then
                raise exception 'organizations_test is not made yet';
              end if;
            end $$;`),
        );
        expect(await qual()).toEqual(['false']);
        const [gone] = await admin.$client`select to_regprocedure('test_visible()') as fn`;
        expect(gone?.fn).toBeNull();
        // The end of the run logs what the file's call made too.
        expect(ran(logged)).toEqual([['policy organizations_test on organizations']]);
      } finally {
        logged.mockRestore();
        await admin.$client`drop policy if exists organizations_test on organizations`;
        await admin.$client`drop function if exists test_visible()`;
      }
    });
  });

  it('refuses the default role passwords for a database that is not on localhost', async () => {
    vi.stubEnv('ONEBRAIN_APP_DB_PASSWORD', '');
    vi.stubEnv('ONEBRAIN_WORKER_DB_PASSWORD', '');
    try {
      await expect(runMigrations('postgres://u:p@db.example.invalid:5432/x')).rejects.toThrow(
        /ONEBRAIN_APP_DB_PASSWORD must be set/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('can run at the same moment on several databases of one server', async () => {
    const created = await Promise.allSettled(
      [1, 2, 3, 4].map(() => createTestDatabase({ migrate: true })),
    );
    await Promise.all(
      created.map((result) => (result.status === 'fulfilled' ? result.value.drop() : undefined)),
    );
    expect(created.map((result) => result.status)).toEqual(Array(4).fill('fulfilled'));
  });

  // On a fresh server both sessions insert the role's first pg_db_role_setting row, and the later
  // one fails with 23505. A role of the test's own: the four real ones have their row by now.
  it('goes on when another session stores the first setting of a role at the same moment (DEV-27250)', async () => {
    const role = `onebrain_test_${randomBytes(6).toString('hex')}`;
    const setting = "statement_timeout = '60s'";
    const winner = postgres(database.url, { max: 1, onnotice: () => {} });
    const loser = postgres(database.url, { max: 1, onnotice: () => {} });
    try {
      await winner.unsafe(`create role ${role}`);
      const [session] = await loser`select pg_backend_pid() as pid`;
      let losing: Promise<unknown> = Promise.resolve();
      await winner.begin(async (sql) => {
        await sql.unsafe(roleSetting(role, setting));
        losing = loser.unsafe(roleSetting(role, setting)).execute();
        losing.catch(() => {}); // Awaited below, after the commit it waits for.
        await vi.waitFor(
          async () => {
            const [row] = await admin.$client`
              select cardinality(pg_blocking_pids(${session?.pid}::int)) as blockers`;
            expect(row?.blockers).toBe(1);
          },
          { timeout: 10_000 },
        );
      });
      await losing;
      const stored = await admin.$client`
        select s.setconfig from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
         where r.rolname = ${role}`;
      expect(stored.map((row) => row.setconfig)).toEqual([['statement_timeout=60s']]);
    } finally {
      await loser.end({ timeout: 5 });
      await winner.unsafe(`drop role if exists ${role}`);
      await winner.end({ timeout: 5 });
    }
  });

  it('lets the app send and the worker fetch a job without owning pg-boss', async () => {
    const sender = createQueue(database.appUrl);
    await sender.start();
    const id = await sender.send(QUEUES.keyRevoke, {
      workspaceId: '00000000-0000-4000-8000-000000000000',
    });
    await sender.stop({ graceful: false });

    const reader = createQueue(database.workerUrl, 'worker');
    await reader.start();
    const jobs = await reader.fetch(QUEUES.keyRevoke);
    await reader.stop({ graceful: false });
    expect(jobs.map((job) => job.id)).toEqual([id]);
  });

  it('indexes the child columns of every foreign key', async () => {
    // An index whose leading columns are the key's, in any order. For a key (workspace_id, x_id),
    // or a longer one that goes on after x_id, an index that starts with x_id also does: ids are
    // unique on their own.
    const missing = await admin.$client`
      select c.conrelid::regclass::text as "table", c.conname as "key"
        from pg_constraint c
       where c.contype = 'f' and c.connamespace = 'public'::regnamespace
         and not exists (
           select 1
             from pg_index i
             cross join lateral (select string_to_array(i.indkey::text, ' ')::int2[] as cols) k
            where i.indrelid = c.conrelid
              and (
                (k.cols[1:cardinality(c.conkey)] @> c.conkey
                  and k.cols[1:cardinality(c.conkey)] <@ c.conkey)
                or (cardinality(c.conkey) >= 2 and k.cols[1] = c.conkey[2]
                  and exists (select 1 from pg_attribute a where a.attrelid = c.conrelid
                                and a.attnum = c.conkey[1] and a.attname = 'workspace_id'))
              ))
       order by 1, 2`;
    expect(missing.map((row) => `${row.table}.${row.key}`)).toEqual([]);
  });

  it('keeps no index on chunks or model_usage that nothing reads, and those a key needs (DEV-17158)', async () => {
    const names = (
      await admin.$client`
        select indexname from pg_indexes
         where schemaname = 'public' and tablename in ('chunks', 'model_usage')`
    ).map((row) => row.indexname as string);
    expect(names).not.toContain('chunks_workspace_idx');
    expect(names).not.toContain('model_usage_workspace_id_unique');
    // chunk_embeddings_chunk_fk points at (workspace_id, id); the workspace keys' deletes use these.
    expect(names).toEqual(
      expect.arrayContaining([
        'chunks_workspace_id_unique',
        'chunks_fill_idx',
        'chunks_node_idx',
        'model_usage_at_idx',
      ]),
    );
  });

  describe('a table lock a request holds', () => {
    const quick = { timeoutMs: 200, attempts: 5, retryWaitMs: 200, maxRetryWaitMs: 200 };
    // What a changed policy or trigger on nodes takes. A file that changed nothing takes no such
    // lock (DEV-14240), so these tests state it.
    const changedNodes = () => changedFolder('lock table nodes in access exclusive mode;');
    // Holds ACCESS SHARE on a table, as a running read does, until release() is called. `mode`:
    // ROW EXCLUSIVE, as a running write does.
    const holdLock = async (table = 'nodes', mode = 'access share') => {
      const holder = postgres(database.url, { max: 1, onnotice: () => {} });
      let release = () => {};
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((locked) => {
        held = holder.begin(async (sql) => {
          await sql.unsafe(`lock table ${table} in ${mode} mode`);
          locked();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      return async () => {
        release();
        await held;
        await holder.end({ timeout: 5 });
      };
    };

    it('makes the migration wait, try again, and finish once the lock is let go', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const release = await holdLock();
        const migrating = runMigrations(database.url, quick, changedNodes());
        await releaseAfterRetry(logged, release);
        await expect(migrating).resolves.toBeUndefined();
        const retries = logged.mock.calls.filter(([line]) =>
          String(line).includes('Migration waited too long for a lock'),
        );
        expect(retries.length).toBeGreaterThan(0);
      } finally {
        logged.mockRestore();
      }
    });

    it('gives up with 55P03 after its last attempt', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const release = await holdLock();
      try {
        await expect(
          runMigrations(
            database.url,
            { ...quick, attempts: 2, retryWaitMs: 50, maxRetryWaitMs: 50 },
            changedNodes(),
          ),
        ).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await release();
        logged.mockRestore();
      }
    });

    // The Drizzle step: the newest migrations pending again, as on the deploy that brought them.
    // Drizzle applies only what is newer than the last applied migration, so the pending ones are
    // the journal's last: from the newest one that changes an older table (its first ALTER TABLE
    // there needs ACCESS EXCLUSIVE, which a running read blocks) to the end, so a newer one that
    // only creates tables (0021) runs again with it. What each made is read from its own file and
    // dropped first, newest first, so they can run again: their tables, and the columns,
    // constraints and indexes they added to older tables.
    // A migration that only makes tables (0018, the web sessions) still waits on an older one: a
    // new table's foreign key takes SHARE ROW EXCLUSIVE on the table it points at, which a
    // running write (ROW EXCLUSIVE) blocks and a read does not.
    const journal = JSON.parse(
      readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const undo = (entry: { tag: string; when: number }) => {
      const migration = readFileSync(
        new URL(`../drizzle/${entry.tag}.sql`, import.meta.url),
        'utf8',
      );
      const made = (pattern: RegExp) =>
        [...migration.matchAll(pattern)].map((match) => match.slice(1) as string[]);
      const created = made(/CREATE TABLE "(\w+)"/g).map(([table]) => table as string);
      const older = (rows: string[][]) =>
        rows.filter(([table]) => !created.includes(table as string));
      const altered = older(made(/ALTER TABLE "(\w+)" ADD (COLUMN|CONSTRAINT) "(\w+)"/g));
      // A migration that only lets a column be null (loop task 48) is undone by forbidding it again.
      const loosened = older(made(/ALTER TABLE "(\w+)" ALTER COLUMN "(\w+)" DROP NOT NULL/g));
      // A migration that widens a CHECK drops it and adds it again under one name (0011): undone by
      // leaving a constraint of that name for its DROP to find.
      const replaced = older(made(/ALTER TABLE "(\w+)" DROP CONSTRAINT "(\w+)"/g));
      // An index it drops and creates again under one name (0011's memories_dedupe_idx) is undone
      // the same way: a plain index of that name on the same columns for its DROP to find.
      const dropped = made(/DROP INDEX "(\w+)"/g).map(([index]) => index as string);
      const remade = older(
        made(/CREATE (?:UNIQUE )?INDEX "(\w+)" ON "(\w+)" USING \w+ \(([^)]*)\)/g),
      )
        .filter(([index]) => dropped.includes(index as string))
        .map(([index, table, columns]) => `create index "${index}" on "${table}" (${columns})`);
      // One it drops for good (0053's agent_talks_in_idx) is made again as an older migration made it.
      const again = dropped
        .filter((index) => !migration.includes(`INDEX "${index}" ON`))
        .flatMap((index) =>
          journal.entries
            .filter(({ when }) => when < entry.when)
            .flatMap(({ tag }) =>
              readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8')
                .split(';')
                .filter((statement) => statement.includes(`INDEX "${index}" ON`)),
            )
            .slice(-1),
        )
        .map((statement) =>
          statement
            .split('\n')
            .filter((line) => !line.trimStart().startsWith('-->'))
            .join('\n')
            .replace(/INDEX "/, 'INDEX IF NOT EXISTS "')
            .trim(),
        );
      // And a column it drops (0046): undone by leaving one of that name for its DROP to find.
      const gone = older(made(/ALTER TABLE "(\w+)" DROP COLUMN "(\w+)"/g));
      const referenced = older(made(/REFERENCES "public"\."(\w+)"/g));
      const changesOlder = altered.length + loosened.length > 0;
      return {
        ...entry,
        locks: altered[0]?.[0] ?? loosened[0]?.[0] ?? referenced[0]?.[0],
        lockedAs: changesOlder ? 'access share' : 'row exclusive',
        statements: [
          ...created.map((table) => `drop table if exists "${table}" cascade`),
          ...made(/CREATE (?:UNIQUE )?INDEX "(\w+)" ON "(\w+)"/g)
            .filter(([, table]) => !created.includes(table as string))
            .map(([index]) => `drop index if exists "${index}"`),
          ...altered.map(([table, what, name]) =>
            what === 'COLUMN'
              ? `alter table "${table}" drop column if exists "${name}" cascade`
              : `alter table "${table}" drop constraint if exists "${name}" cascade`,
          ),
          ...loosened.map(
            ([table, column]) => `alter table "${table}" alter column "${column}" set not null`,
          ),
          // Dropped first: a test that leaves the migration unapplied (55P03) means the next undo
          // finds the constraint already there (DEV-19510's 0035 drops one and adds none back).
          ...replaced.map(
            ([table, name]) =>
              `alter table "${table}" drop constraint if exists "${name}", add constraint "${name}" check (true)`,
          ),
          ...remade,
          ...again,
          ...gone.map(
            ([table, name]) => `alter table "${table}" add column if not exists "${name}" text`,
          ),
        ],
      };
    };
    // Newest first, back to the first one that locks an older table.
    const pending: ReturnType<typeof undo>[] = [];
    for (const entry of [...journal.entries].sort((a, b) => b.when - a.when)) {
      pending.push(undo(entry));
      if (pending.at(-1)?.locks) break;
    }
    const newest = pending[0] as ReturnType<typeof undo>;
    const oldest = pending.at(-1) as ReturnType<typeof undo>;
    const lockedTable = oldest.locks as string;
    const lockedAs = oldest.lockedAs;
    const applied = async () =>
      (
        await admin.$client`select 1 from drizzle.__drizzle_migrations
          where created_at = ${String(newest.when)}::bigint`
      ).length;
    const unapply = async () => {
      expect(lockedTable, 'no migration alters an older table: pick a lock by hand').toBeTruthy();
      await admin.$client.unsafe(pending.flatMap((entry) => entry.statements).join(';\n'));
      await admin.$client`delete from drizzle.__drizzle_migrations
        where created_at >= ${String(oldest.when)}::bigint`;
    };
    const retries = (logged: { mock: { calls: unknown[][] } }) =>
      logged.mock.calls.filter(([line]) =>
        String(line).includes('Migration waited too long for a lock'),
      );
    // Lets the lock go once the migration has given up on it at least once. A fixed 900 ms guessed
    // how fast a loaded runner reaches the locked step, and some runners took longer.
    const releaseAfterRetry = async (
      logged: { mock: { calls: unknown[][] } },
      release: () => Promise<void>,
    ) => {
      try {
        await expect
          .poll(() => retries(logged).length, { interval: 25, timeout: 20_000 })
          .toBeGreaterThan(0);
      } finally {
        await release();
      }
    };

    it('gives the Drizzle step the same lock timeout: it gives up with 55P03 after its attempts', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      await unapply();
      const release = await holdLock(lockedTable, lockedAs);
      const migrating = runMigrations(database.url, {
        ...quick,
        attempts: 2,
        retryWaitMs: 50,
        maxRetryWaitMs: 50,
      });
      const ended = migrating.then(
        () => 'applied',
        (error: unknown) => error,
      );
      // At the lock, or past its first wait for it. What it does before took a busy runner over 5 seconds.
      const there = async () => {
        const waits = await admin.$client`
          select 1 from pg_locks where relation = ${lockedTable}::regclass and not granted
             and database = (select oid from pg_database where datname = current_database())`;
        expect(waits.length + retries(logged).length).toBeGreaterThan(0);
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([ended, vi.waitFor(there, { timeout: 25_000, interval: 20 })]);
        const outcome = await Promise.race([
          ended,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 5_000, 'still waiting');
          }),
        ]);
        expect(outcome).toMatchObject({ cause: { code: '55P03' } });
        expect(retries(logged)).toHaveLength(1);
        expect(await applied()).toBe(0);
      } finally {
        clearTimeout(timer);
        await release();
        await migrating.catch(() => {});
        logged.mockRestore();
      }
    });

    it('lets the Drizzle step wait, try again and apply its migration once the lock is let go', async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await unapply();
        const release = await holdLock(lockedTable, lockedAs);
        const migrating = runMigrations(database.url, quick);
        await releaseAfterRetry(logged, release);
        await expect(migrating).resolves.toBeUndefined();
        expect(retries(logged).length).toBeGreaterThan(0);
        expect(await applied()).toBe(1);
      } finally {
        logged.mockRestore();
      }
    });
  });

  it('gives the app role no way to change or remove a queued job', async () => {
    const app = database.connect('app');
    await expect(app.$client`update pgboss.job set state = 'completed'`).rejects.toThrow(
      /permission denied/,
    );
    await expect(app.$client`delete from pgboss.job`).rejects.toThrow(/permission denied/);
  });
});
