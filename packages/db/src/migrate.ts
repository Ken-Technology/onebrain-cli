import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installQueues, log, rolePasswords } from '@onebrain/core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const SQL_FOLDER = fileURLToPath(new URL('../sql', import.meta.url));

// Where the hash of the sql/ files last run is kept: its own schema, as the app roles have no
// business with it and the tests expect public to hold only the product's tables.
const STATE_SCHEMA = 'onebrain_deploy';
const STATE_TABLE = `${STATE_SCHEMA}.sql_files`;
// The fills of existing rows that a run finished, by name: each walks its table once per database.
const FILLS_TABLE = `${STATE_SCHEMA}.fills`;

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

// Session advisory lock held for the whole run, so two runs on one database take turns.
const MIGRATE_LOCK = 7_412_093_311;
// How long a run waits for that lock in all: the session's statement_timeout, which ended the wait
// while it was one statement. And how long between two tries.
const LOCK_WAIT_MS = 20 * 60_000;
const LOCK_TRY_MS = 200;

/**
 * The advisory lock of a run that builds the search index (deploy/selfhost/onebrain-search-index):
 * it holds a lock on the vectors' table for minutes.
 */
export const SEARCH_INDEX_LOCK = 33_138_001;

/**
 * The graph of every vector (sql/46-vector-index.sql). Once the lists are valid (LISTS_INDEX, or
 * MEMORY_LISTS_INDEX and FILE_LISTS_INDEX, domain/src/search/query.ts) every search walks those
 * instead.
 */
const GRAPH_INDEX = 'chunk_embeddings_embedding_hnsw_idx';
const LISTS_INDEX = 'chunk_embeddings_embedding_lists_idx';
const PART_INDEXES = ['chunk_embeddings_memory_lists_idx', 'chunk_embeddings_file_lists_idx'];

/**
 * How long the Drizzle step and the sql/ transaction wait for one table lock (`timeoutMs`), how
 * often each runs (`attempts`), and the wait before starting over (`retryWaitMs`, doubling up to
 * `maxRetryWaitMs`). `dropMs` and `buildMs`: how long dropGraph and buildBeside may take in all.
 */
export type LockSchedule = {
  timeoutMs: number;
  attempts: number;
  retryWaitMs: number;
  maxRetryWaitMs: number;
  dropMs?: number;
  buildMs?: number;
};

// A deploy may migrate while the old worker still runs the loop, so a step can lose its lock to
// live jobs many times in a row. 13 waits between tries add up to 4 to 5 minutes, and none holds a
// lock. Within a try each lock wait lasts at most 5 seconds, and requests queue behind it. A try
// keeps the locks it took while it waits for the next, so a Drizzle step on several tables can lose
// a deadlock. sql/ does not: apply_definitions() locks all changed tables together
// (onebrain_deploy.lock_together).
//
// lock_timeout limits only the wait: a lock once taken is held to the end of the step, so work that
// grows with its table (an index build, a rewrite, a constraint's check) never runs here on a big
// one. onebrain_deploy.index refuses such an index in sql/, and migrate-guard.test.ts such a
// Drizzle migration.
export const LOCK_SCHEDULE: LockSchedule = {
  timeoutMs: 5_000,
  attempts: 14,
  retryWaitMs: 2_000,
  maxRetryWaitMs: 30_000,
};

/**
 * The wait after failed attempt `attempt` (1 for the first): doubled each time, less a random fifth
 * at most, so a retry does not keep meeting the same job.
 */
export function retryWaitMs(
  lock: LockSchedule,
  attempt: number,
  random: () => number = Math.random,
): number {
  const step = Math.min(lock.maxRetryWaitMs, lock.retryWaitMs * 2 ** (attempt - 1));
  return Math.round(step * (0.8 + 0.2 * random()));
}
// What a live request can do to a migration step: hold a lock past lock_timeout (55P03), or
// take locks in the other order, so Postgres ends one side as a deadlock (40P01). Both pass, so
// both start the step over.
const RETRIED = new Set(['55P03', '40P01']);

// The SQLSTATE of `error`, or of the database error Drizzle wraps in `cause` (DrizzleQueryError).
const codeOf = (error: unknown): unknown => {
  if (typeof error !== 'object' || error === null) return null;
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return (
    code ??
    (typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : null)
  );
};

/** Whether a migration step starts over after `error`: a lock wait that ran out, or a deadlock. */
export function retriesMigration(error: unknown): boolean {
  const code = codeOf(error);
  return typeof code === 'string' && RETRIED.has(code);
}

/** SQLSTATE insufficient_privilege: what a server answers a statement it keeps for superusers. */
const INSUFFICIENT_PRIVILEGE = '42501';
/** SQLSTATE query_canceled: a statement_timeout that ran out, or somebody's cancel. */
const QUERY_CANCELED = '57014';
/** SQLSTATE feature_not_supported. */
const FEATURE_NOT_SUPPORTED = '0A000';

/** The oldest pgvector One Brain runs on: iterative index scans (hnsw.iterative_scan) came in 0.8.0. */
export const MIN_PGVECTOR = '0.8.0';

/** What the migrate step reads about its admin and the server before it changes anything. */
export type ServerFacts = {
  admin: string; // current_user
  database: string;
  superuser: boolean;
  bypassrls: boolean;
  createrole: boolean;
  ownsDatabase: boolean; // the admin owns the database, or has its owner's privileges
  serverVersion: number; // server_version_num: 170006 for 17.6
  vectorInstalled: string | null; // pgvector's version in this database
  vectorAvailable: string | null; // the version create extension would install; null when the server has none
};

// Whether `version` (such as '0.8.7') is `min` or newer, part by part as numbers.
function atLeast(version: string, min: string): boolean {
  const parts = (text: string) => text.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [have, need] = [parts(version), parts(min)];
  for (let i = 0; i < Math.max(have.length, need.length); i++) {
    const step = (have[i] ?? 0) - (need[i] ?? 0);
    if (step !== 0) return step > 0;
  }
  return true;
}

/**
 * Why the admin of `facts` cannot migrate its database, one sentence each. Every server needs
 * pgvector MIN_PGVECTOR or newer. An admin that is no superuser (Azure, Amazon RDS, Cloud SQL) also
 * needs Postgres 16, BYPASSRLS, CREATEROLE and the database: the owner role keeps BYPASSRLS, as
 * every table forces row-level security, and only a role that has it can give it.
 */
export function serverProblems(facts: ServerFacts): string[] {
  const problems: string[] = [];
  const vector = facts.vectorInstalled ?? facts.vectorAvailable;
  if (vector === null) {
    problems.push(
      `The server has no pgvector extension. One Brain needs pgvector ${MIN_PGVECTOR} or newer (on Azure Database for PostgreSQL, add vector to the azure.extensions server parameter).`,
    );
  } else if (!atLeast(vector, MIN_PGVECTOR)) {
    problems.push(
      facts.vectorInstalled === null
        ? `The server offers pgvector ${vector}. One Brain needs ${MIN_PGVECTOR} or newer.`
        : `Database "${facts.database}" has pgvector ${vector}. One Brain needs ${MIN_PGVECTOR} or newer: run "alter extension vector update" there as a role that may.`,
    );
  }
  if (facts.superuser) return problems;
  if (facts.serverVersion < 160000) {
    problems.push(
      `Postgres ${Math.floor(facts.serverVersion / 10000)} needs a superuser to migrate One Brain. With an admin that is not one, it needs Postgres 16 or newer.`,
    );
  }
  if (!facts.bypassrls) {
    problems.push(
      `The admin role "${facts.admin}" lacks BYPASSRLS. One Brain's owner role needs BYPASSRLS, as every table forces row-level security, and only a superuser or a role that has BYPASSRLS can give it. Give "${facts.admin}" BYPASSRLS, or run One Brain's own Postgres container on this cloud instead.`,
    );
  }
  if (!facts.createrole) {
    problems.push(
      `The admin role "${facts.admin}" lacks CREATEROLE: the migrate step creates and updates One Brain's four roles.`,
    );
  }
  if (!facts.ownsDatabase) {
    problems.push(
      `The admin role "${facts.admin}" does not own database "${facts.database}": create the database as "${facts.admin}", or make it the owner.`,
    );
  }
  return problems;
}

/** Reads ServerFacts on the admin connection. */
async function serverFacts(client: postgres.Sql): Promise<ServerFacts> {
  const [facts] = await client.unsafe<ServerFacts[]>(`
    select current_user::text as "admin",
           current_database()::text as "database",
           r.rolsuper as "superuser",
           r.rolbypassrls as "bypassrls",
           r.rolcreaterole as "createrole",
           pg_has_role(current_user, d.datdba, 'usage') as "ownsDatabase",
           current_setting('server_version_num')::int as "serverVersion",
           (select extversion from pg_extension where extname = 'vector') as "vectorInstalled",
           (select default_version from pg_available_extensions where name = 'vector')
             as "vectorAvailable"
      from pg_roles r, pg_database d
     where r.rolname = current_user and d.datname = current_database()`);
  if (!facts) throw new Error('The migrate step could not read its own role');
  return facts;
}

/**
 * Runs `statement`; false, with nothing done, when the server refuses it with a SQLSTATE in
 * `refusals`: by default 42501, what a server answers a statement it keeps for superusers.
 */
export async function ranIfAllowed(
  client: postgres.Sql,
  statement: string,
  refusals: readonly string[] = [INSUFFICIENT_PRIVILEGE],
): Promise<boolean> {
  try {
    await client.unsafe(statement);
    return true;
  } catch (error) {
    const code = codeOf(error);
    if (typeof code === 'string' && refusals.includes(code)) return false;
    throw error;
  }
}

/**
 * Keeps this session's statements, which hold the roles' passwords, out of the statistics that keep
 * statement text. Where this admin may not turn pg_stat_statements off for a session, the server's
 * value has to be off already: the step stops when the server records them. Azure's Query Store is
 * set for the whole server only: the step stops when it captures utility statements too.
 */
export async function keepPasswordsOutOfStats(client: postgres.Sql): Promise<void> {
  const setting = 'set pg_stat_statements.track_utility = off';
  const turnedOff = await ranIfAllowed(client, setting);
  const [server] = await client.unsafe<
    { statements: string | null; queryStore: string | null; queryStoreUtility: string | null }[]
  >(`select current_setting('pg_stat_statements.track_utility', true) as "statements",
      current_setting('pg_qs.query_capture_mode', true) as "queryStore",
      current_setting('pg_qs.track_utility', true) as "queryStoreUtility"`);
  if (!turnedOff) {
    if (server?.statements === 'on') {
      throw new Error(
        'This server keeps utility statements in pg_stat_statements (pg_stat_statements.track_utility is on), and only a superuser may turn that off for a session: the migrate step would leave the role passwords there. Set the server parameter pg_stat_statements.track_utility to off, then run it again.',
      );
    }
    log.warn('The migrate step skipped a setting only a superuser may make on this server', {
      setting,
      serverValue: server?.statements ?? null,
    });
  }
  const capture = server?.queryStore ?? null;
  if (capture !== null && capture !== 'none' && server?.queryStoreUtility !== 'off') {
    throw new Error(
      `Azure's Query Store keeps the text of this server's statements, utility statements included, in azure_sys (pg_qs.query_capture_mode is ${capture}, pg_qs.track_utility is ${server?.queryStoreUtility ?? 'not set'}): the migrate step would leave its role statements there. Set the server parameter pg_qs.track_utility to off on the server, then run it again.`,
    );
  }
}

// Runs `step` again after a lock wait that ran out or a lost deadlock, up to `lock.attempts` times. A
// search index being built gives way to it, and its next run starts over: no deploy fails with one.
async function retryingLocks<T>(
  client: postgres.Sql,
  lock: LockSchedule,
  step: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (!retriesMigration(error) || attempt >= lock.attempts) {
        throw error;
      }
      const waitMs = retryWaitMs(lock, attempt);
      log.warn('Migration waited too long for a lock, or lost a deadlock; trying again', {
        attempt,
        attempts: lock.attempts,
        code: codeOf(error),
        waitMs,
      });
      // As the admin, as whom the build runs: the owner role may not cancel it.
      await client.unsafe(`reset role;
        select pg_cancel_backend(pid) from pg_locks
         where locktype = 'advisory' and granted and classid = 0 and objid = ${SEARCH_INDEX_LOCK}
           and database = (select oid from pg_database where datname = current_database());
        set role onebrain_owner;`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/**
 * Drops the graph of every vector once the lists are valid: nothing reads it from then on. On every
 * run, as the lists become valid between two deploys. `concurrently` waits for vacuums, index
 * builds and open transactions, so it gets `withinMs` in all, then the deploy goes on: the graph is
 * left as it was, or invalid, and the next run drops it.
 */
async function dropGraph(client: postgres.Sql, withinMs: number): Promise<void> {
  const valid = (index: string) =>
    `coalesce((select i.indisvalid from pg_index i
                where i.indexrelid = to_regclass('public.${index}')), false)`;
  const [graph] = await client.unsafe<{ unused: boolean }[]>(`
    select to_regclass('public.${GRAPH_INDEX}') is not null
           and (${valid(LISTS_INDEX)} or (${PART_INDEXES.map(valid).join(' and ')})) as unused`);
  if (!graph?.unused) return;
  await client.unsafe(`set statement_timeout = ${withinMs}`);
  try {
    await client.unsafe(`drop index concurrently if exists public.${GRAPH_INDEX}`);
    log.info('Dropped the old vector index: search walks the lists, and nothing read it any more', {
      index: GRAPH_INDEX,
    });
  } catch (error) {
    if (codeOf(error) !== QUERY_CANCELED && !retriesMigration(error)) throw error;
    log.warn('The old vector index could not be dropped now; the next deploy tries again', {
      index: GRAPH_INDEX,
      code: codeOf(error),
      withinMs,
    });
  }
}

/**
 * An index the migrate step builds beside reads and writes (buildBeside). `statement` is `create
 * index concurrently <name>` and then, to the letter, what pg_get_indexdef says of the result, so
 * an index that is already right is known as such (migrate-beside.test.ts).
 */
export type BesideIndex = { name: string; statement: string };

/**
 * The indexes find reads the newest sessions from (sql/424-agent-find.sql). Not in sql/: those
 * files run in one transaction, where a build holds up every write to the table.
 */
export const BESIDE_INDEXES: BesideIndex[] = [
  {
    name: 'agent_sessions_newest_idx',
    statement: `create index concurrently agent_sessions_newest_idx ON public.agent_sessions
      USING btree (workspace_id, state, seen_slot, started_at DESC, id, seen_at)
      WHERE ((id = root_id) AND (state <> 'ended'::text) AND (NOT private) AND (NOT limited))`,
  },
  {
    name: 'agent_sessions_repo_newest_idx',
    statement: `create index concurrently agent_sessions_repo_newest_idx ON public.agent_sessions
      USING btree (workspace_id, repo, state, seen_slot, started_at DESC, id, seen_at)
      WHERE ((id = root_id) AND (state <> 'ended'::text) AND (NOT private) AND (NOT limited))`,
  },
  {
    name: 'agent_sessions_person_newest_idx',
    statement: `create index concurrently agent_sessions_person_newest_idx ON public.agent_sessions
      USING btree (workspace_id, person_id, state, seen_slot, started_at DESC, id, seen_at, repo)
      WHERE ((id = root_id) AND (state <> 'ended'::text))`,
  },
  {
    name: 'agent_sessions_below_idx',
    statement: `create index concurrently agent_sessions_below_idx ON public.agent_sessions
      USING btree (workspace_id, person_id, root_id)
      WHERE ((state = 'working'::text) AND (id <> root_id))`,
  },
];

const oneLine = (statement: string): string => statement.replace(/\s+/g, ' ').trim();

/** What buildBeside writes on an index it built: the statement it was built by, as a hash. */
const builtBy = (statement: string): string =>
  `Built by migrate: ${createHash('sha256').update(oneLine(statement)).digest('hex').slice(0, 16)}`;

/** What pg_get_indexdef says of the index that `statement` makes (BesideIndex). */
export const definitionOf = (statement: string): string =>
  oneLine(statement).replace(/^create index concurrently /, 'CREATE INDEX ');

// What a replacement is built as, and what the index it replaces is called until it is dropped.
const [NEW, OLD] = ['_new', '_old'];

/**
 * Whether the session is gone: the server ended it (class 57P, not 57014) or the connection broke.
 * postgres.js then opens a new one without the owner role and the run's lock.
 */
export function lostSession(error: unknown): boolean {
  const code = codeOf(error);
  return typeof code === 'string' && /^(08\w{3}|57P\w{2}|CONNECT[A-Z_]*|E[A-Z_]+)$/.test(code);
}

/**
 * Brings each of `indexes` to what its statement makes, on every run, so a build that did not get
 * through is made up for by a later deploy:
 *
 * - none, or an invalid one: drop and build, and write the statement as its comment;
 *
 * - valid with that comment: nothing;
 *
 * - valid, same definition, other comment: keep it and write the comment;
 *
 * - valid, other definition: build `<name>_new`, swap the names in one transaction and drop the old
 * one, so find never reads without an index.
 *
 * No read or write waits. Each index gets its share of `withinMs`, so one long transaction cannot
 * leave the others untried. Whatever stops a build, the deploy goes on with a warning (the code
 * reads the same, only more rows), except a lost session, which fails the step.
 */
export async function buildBeside(
  client: postgres.Sql,
  indexes: BesideIndex[],
  withinMs: number,
): Promise<void> {
  type There = { name: string; valid: boolean; by: string | null; def: string };
  const there = await client.unsafe<There[]>(
    `select c.relname as name, i.indisvalid as valid, obj_description(c.oid, 'pg_class') as by,
            pg_get_indexdef(i.indexrelid) as def
       from pg_index i join pg_class c on c.oid = i.indexrelid
      where c.relnamespace = 'public'::regnamespace and c.relname = any($1::text[])`,
    [indexes.flatMap(({ name }) => [name, name + NEW, name + OLD])],
  );
  const has = (name: string) => there.find((index) => index.name === name);
  // Those with something to do. `fits`: it is as its statement makes it; `marked`: and says so.
  const work = indexes.flatMap(({ name, statement }) => {
    const [now, by] = [has(name), builtBy(statement)];
    const left = [name + NEW, name + OLD].filter(has);
    const fits = now?.valid === true && (now.by === by || now.def === definitionOf(statement));
    const marked = fits && now?.by === by;
    const waits = !fits || left.length > 0;
    return marked && !waits ? [] : [{ name, statement, now, by, left, fits, marked, waits }];
  });
  let turns = work.filter(({ waits }) => waits).length;
  const until = Date.now() + withinMs;
  try {
    for (const { name, statement, now, by, left, fits, marked, waits } of work) {
      const began = Date.now();
      const end = waits ? began + Math.floor((until - began) / turns--) : until;
      // Up to the end of its share, and no statement once that is over: 0 would mean no limit.
      const run = async (one: string) => {
        const ms = end - Date.now();
        if (ms <= 0) throw new Error('The time for the indexes ran out before this one');
        await client.unsafe(`set statement_timeout = ${ms}`);
        await client.unsafe(one);
      };
      const mark = `comment on index public.${name} is ${literal(by)}`;
      // Whether the index is as it should be: what fails after that is the drop of what was left.
      let made = marked;
      try {
        for (const one of left) await run(`drop index concurrently if exists public.${one}`);
        if (fits && !marked) {
          await run(mark);
          made = true;
          log.info('Kept an index that is as its statement makes it, and wrote that on it', {
            index: name,
          });
        } else if (!fits) {
          if (now?.valid) {
            await run(statement.replace(name, name + NEW));
            // One statement, so one transaction: no moment without an index of that name.
            await run(`alter index public.${name} rename to ${name + OLD};
              alter index public.${name + NEW} rename to ${name};
              ${mark}`);
          } else {
            if (now) await run(`drop index concurrently if exists public.${name}`);
            await run(statement);
            await client.unsafe(mark);
          }
          made = true;
          log.info('Built an index beside reads and writes', {
            index: name,
            replaced: now !== undefined,
            ms: Date.now() - began,
          });
          if (now?.valid) await run(`drop index concurrently if exists public.${name + OLD}`);
        }
      } catch (error) {
        if (lostSession(error)) throw error;
        log.warn(
          made
            ? 'What a replaced index left could not be dropped now; the next deploy drops it'
            : 'An index could not be built now; the next deploy builds it',
          {
            index: name,
            code: codeOf(error),
            error: error instanceof Error ? error.message : String(error),
            withinMs,
          },
        );
      }
    }
  } finally {
    await client.unsafe("set statement_timeout = '20min'");
  }
}

/**
 * Takes the run's lock, after any other run that holds it. In tries, each a statement that ends at
 * once: waiting inside one statement held its snapshot, which the other run's index builds wait
 * for, a deadlock. postgres.js opens a new session when one ends, without this run's settings, so
 * the wait fails when a try is not in the first try's session.
 */
async function takeRunLock(client: postgres.Sql): Promise<void> {
  const until = Date.now() + LOCK_WAIT_MS;
  let session: number | undefined;
  for (;;) {
    const [lock] = await client.unsafe<{ held: boolean; pid: number }[]>(
      `select pg_try_advisory_lock(${MIGRATE_LOCK}) as held, pg_backend_pid() as pid`,
    );
    session ??= lock?.pid;
    if (lock?.pid !== session) {
      throw new Error(
        'The session of this migrate step ended while it waited for another one; this one changed nothing',
      );
    }
    if (lock?.held) return;
    if (Date.now() >= until) {
      throw new Error(
        'Another migrate step has held this database for 20 minutes; this one changed nothing',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_TRY_MS));
  }
}

/**
 * Roles are shared by every database on the server, so two migrations can reach this at once
 * (parallel test databases do): tolerates the role existing and a concurrent alter.
 */
function ensureRole(name: string, attributes: string): string {
  return `do $onebrain$
begin
  begin
    create role ${name} ${attributes};
  exception when duplicate_object or unique_violation then null;
  end;
  begin
    alter role ${name} ${attributes};
  exception when internal_error then null;
  end;
end $onebrain$;`;
}

/**
 * A setting the role's new sessions start with. Tolerates a concurrent alter, as ensureRole does:
 * every run sets the same settings.
 */
export function roleSetting(name: string, setting: string): string {
  return `do $onebrain$
begin
  alter role ${name} set ${setting};
exception when internal_error or unique_violation then null;
end $onebrain$;`;
}

/**
 * Postgres 16 gives an admin that is no superuser ADMIN OPTION alone on a role it makes, so it
 * could not `set role onebrain_owner`, connect pg-boss as it, or read a table.
 */
const OWNER_FOR_ADMIN = `do $onebrain$
begin
  grant onebrain_owner to current_user with inherit true, set true;
exception when internal_error or unique_violation then null;
end $onebrain$;`;

/**
 * Brings a database up to date. `databaseUrl` is an admin connection (see serverProblems, checked
 * before anything changes). Order: roles, then as onebrain_owner the numbered migrations, every
 * file in ../sql in name order, fillOnce, pg-boss's schema and queues, buildBeside and dropGraph.
 * The role passwords (ONEBRAIN_APP_DB_PASSWORD, ONEBRAIN_WORKER_DB_PASSWORD,
 * ONEBRAIN_LOOP_DB_PASSWORD) must be set unless the database is on localhost. The sql/ files run
 * only when they changed (sqlHash), so other deploys take no table lock for them. `lock` and
 * `sqlFolder` are for tests.
 */
export async function runMigrations(
  databaseUrl: string,
  lock: LockSchedule = LOCK_SCHEDULE,
  sqlFolder: string = SQL_FOLDER,
): Promise<void> {
  const passwords = rolePasswords([databaseUrl]);
  const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    // This session's own limits, as role settings never reach the admin: a stuck statement or idle
    // transaction ends the run instead of holding table locks for ever.
    await client.unsafe(`set statement_timeout = '20min';
      set idle_in_transaction_session_timeout = '5min';`);
    // What this admin may do here, read before anything changes: on a server One Brain cannot run
    // on, the step stops now and names every reason at once.
    const facts = await serverFacts(client);
    const problems = serverProblems(facts);
    if (problems.length > 0) {
      throw new Error(
        `The migrate step cannot run here:\n${problems.map((problem) => `- ${problem}`).join('\n')}`,
      );
    }
    // The role statements below hold the roles' passwords: none of this session's utility
    // statements goes into pg_stat_statements, which keeps their text on disk.
    await keepPasswordsOutOfStats(client);
    await takeRunLock(client);
    await client.unsafe(ensureRole('onebrain_owner', 'nologin bypassrls'));
    await client.unsafe(
      ensureRole(
        'onebrain_app',
        `login nobypassrls password ${literal(passwords.ONEBRAIN_APP_DB_PASSWORD)}`,
      ),
    );
    // The API holds 10 connections (client.ts) and a statement keeps one until it ends, so
    // statements end after a minute. Workspace delete and audit verify set their own.
    await client.unsafe(roleSetting('onebrain_app', "statement_timeout = '60s'"));
    // An idle transaction holds its connection, row locks and vacuum's horizon, and nothing in a
    // request waits a minute between statements. No JIT: compiling took a third of the time of
    // search's loadFactors.
    await client.unsafe(roleSetting('onebrain_app', "idle_in_transaction_session_timeout = '60s'"));
    await client.unsafe(roleSetting('onebrain_app', 'jit = off'));
    await client.unsafe(
      ensureRole(
        'onebrain_worker',
        `login nobypassrls password ${literal(passwords.ONEBRAIN_WORKER_DB_PASSWORD)}`,
      ),
    );
    await client.unsafe(
      ensureRole(
        'onebrain_loop',
        `login nobypassrls password ${literal(passwords.ONEBRAIN_LOOP_DB_PASSWORD)}`,
      ),
    );
    // pg-boss expires a job after 15 minutes but does not end its SQL, which would hold a
    // connection, the horizon and, in the loop, the key row. So statements end first: 10 minutes
    // for the worker, 2 for the loop; a job that needs longer sets its own. Model and provider
    // calls happen between transactions. Never a transaction_timeout: a job that keeps running
    // statements must not be cut.
    await client.unsafe(roleSetting('onebrain_worker', "statement_timeout = '10min'"));
    await client.unsafe(
      roleSetting('onebrain_worker', "idle_in_transaction_session_timeout = '5min'"),
    );
    await client.unsafe(roleSetting('onebrain_loop', "statement_timeout = '2min'"));
    await client.unsafe(
      roleSetting('onebrain_loop', "idle_in_transaction_session_timeout = '5min'"),
    );
    // As the admin, so a superuser creates it whether or not the server marks it trusted, and any
    // other admin where the server lets it (Azure: vector in the azure.extensions parameter).
    if (!(await ranIfAllowed(client, 'create extension if not exists vector'))) {
      throw new Error(
        `The admin role "${facts.admin}" may not create the vector extension in database "${facts.database}". On Azure Database for PostgreSQL, add vector to the azure.extensions server parameter; elsewhere, create it there once as a role that may.`,
      );
    }
    // Statement statistics for the operator. Where this admin may not create it the step goes on.
    // Azure refuses with an undocumented SQLSTATE, so feature_not_supported counts too.
    const statistics = 'create extension if not exists pg_stat_statements';
    if (
      !(await ranIfAllowed(client, statistics, [INSUFFICIENT_PRIVILEGE, FEATURE_NOT_SUPPORTED]))
    ) {
      log.warn('The migrate step skipped a statement the server does not let its admin run', {
        statement: statistics,
        instead:
          'Statement statistics stay off until a role that may creates the extension (on Azure, add it to azure.extensions).',
      });
    }
    // No temporary tables for the app roles: one could stand in for a real table in a query.
    await client.unsafe(`do $$ begin
      execute format('grant create on database %I to onebrain_owner', current_database());
      execute format('revoke temporary on database %I from public', current_database());
    end $$`);
    await client.unsafe('grant usage, create on schema public to onebrain_owner');
    // The loop role is in no default privilege (0000): it holds what sql/71-loop-role.sql grants
    // by name and nothing else. Nothing on pgboss either: loop jobs send through the worker's queue.
    await client.unsafe('grant usage on schema public to onebrain_loop');
    if (!facts.superuser) {
      await client.unsafe(OWNER_FOR_ADMIN);
    }

    // One connection, so the role lasts for everything below.
    await client.unsafe('set role onebrain_owner');
    // A migration's ALTER TABLE waits behind a live read and every request queues behind it, so it
    // waits and starts over as the sql/ files do. Drizzle runs all pending migrations in one
    // transaction, so a failed try applied none. The setting is reset at once.
    await retryingLocks(client, lock, async () => {
      await client.unsafe(`set lock_timeout = ${lock.timeoutMs}`);
      try {
        await migrate(drizzle(client), { migrationsFolder });
      } finally {
        await client.unsafe('reset lock_timeout');
      }
    });

    // This one column first and alone (sql/373-access-definers.sql): added in the transaction below
    // it kept its table locked while the deploy waited for memories, and a save locks the two in
    // the other order.
    await retryingLocks(client, lock, async () => {
      await client.begin(async (tx) => {
        await tx.unsafe(`set local lock_timeout = ${lock.timeoutMs}`);
        await tx.unsafe(`
          do $$
          begin
            if to_regclass('public.forgotten_memories') is not null
               and not exists (select 1 from information_schema.columns
                                where table_schema = 'public' and table_name = 'forgotten_memories'
                                  and column_name = 'access_keys') then
              alter table public.forgotten_memories add column access_keys uuid[];
            end if;
          end $$`);
      });
    });

    // One transaction, so a policy a later file replaces is never live in between. The files go
    // through sql/00-deploy-helpers.sql, which locks only the tables that changed, all together and
    // only while they change. When it cannot get a lock it starts over (LOCK_SCHEDULE).
    const files = sqlFileOrder(readdirSync(sqlFolder).filter((file) => file.endsWith('.sql')));
    const hash = await sqlHash(client, sqlFolder, files);
    await client.unsafe(`create schema if not exists ${STATE_SCHEMA}`);
    await client.unsafe(
      `create table if not exists ${STATE_TABLE} (only_row boolean primary key default true check (only_row), hash text not null)`,
    );
    const [stored] = await client.unsafe<{ hash: string }[]>(`select hash from ${STATE_TABLE}`);
    if (stored?.hash === hash) {
      log.info('The sql/ files are the ones this database already has; not running them again', {
        hash,
      });
    } else {
      await retryingLocks(client, lock, async () => {
        await client.begin(async (tx) => {
          await tx.unsafe(`set local lock_timeout = ${lock.timeoutMs}`);
          await tx.unsafe('set local onebrain_deploy.defer = on');
          for (const file of files) {
            await tx.unsafe(readFileSync(join(sqlFolder, file), 'utf8'));
          }
          // In the same transaction as the files: a failed run stores nothing. Before the locks
          // below, which every request waits for until the commit.
          await tx.unsafe(
            `insert into ${STATE_TABLE} (hash) values ($1)
             on conflict (only_row) do update set hash = excluded.hash`,
            [hash],
          );
          // What the run made or dropped, each with its table's exclusive lock, by name: a name
          // that is there on every deploy is a statement the helpers cannot compare.
          const [applied] = await tx.unsafe<{ made: string[] }[]>(
            'select onebrain_deploy.apply_definitions() as made',
          );
          const made = applied?.made ?? [];
          log.info('Ran the sql/ files', { policiesAndTriggersMade: made.length, made });
        });
      });
    }

    // Nodes below a file, or with ancestors as an array of arrays
    // (sql/442-nothing-below-a-file.sql): the guard refuses new ones, but a restore loads rows with
    // triggers off. So on every run. A look that fails stops no deploy.
    try {
      const [look] = await client.unsafe<
        { below: number; nodes: string | null; repair: number; rows: string | null }[]
      >(
        `select b.found as below, b.nodes, r.found as repair, r.nodes as rows
           from nodes_below_files() b, nodes_ancestors_to_repair() r`,
      );
      if (look && look.below > 0) {
        log.warn(`Nodes that lie below a file: ${look.below}`, { detail: look.nodes });
      }
      if (look && look.repair > 0) {
        log.warn(`Nodes whose ancestors are not a list of ids, to repair: ${look.repair}`, {
          detail: look.rows,
        });
      }
    } catch (error) {
      log.warn('The look for nodes below a file failed; the deploy goes on', {
        code: codeOf(error),
      });
    }

    await fillOnce(client, lock, JOB_WRITTEN_AT);
    await fillOnce(client, lock, SEEN_SLOT);

    await installQueues(databaseUrl);
    // The API only sends jobs (select and insert); the worker fetches, completes and retries them.
    await client.unsafe(`
      grant usage on schema pgboss to onebrain_app, onebrain_worker;
      revoke update, delete, truncate on all tables in schema pgboss from onebrain_app;
      grant select, insert on all tables in schema pgboss to onebrain_app;
      grant select, insert, update, delete on all tables in schema pgboss to onebrain_worker;
      grant usage on all sequences in schema pgboss to onebrain_app, onebrain_worker;
      grant execute on all functions in schema pgboss to onebrain_app, onebrain_worker;
    `);
    // After all that a request needs: nothing waits for these, and the code reads without them.
    await buildBeside(client, BESIDE_INDEXES, lock.buildMs ?? 120_000);
    // Last: it sets the session's statement_timeout, and a deploy that is cut off here has all the rest.
    await dropGraph(client, lock.dropMs ?? 60_000);
  } finally {
    await client.end({ timeout: 5 }); // ending the session releases the lock
  }
}

/**
 * A fill of rows from before a column, in pages by the table's key. `page` fills what it has to
 * among the next `$2` rows after id `$1` and answers `last` (null at the end) and `filled`. It
 * changes no filled row, so it is safe to run twice and to stop anywhere.
 */
export type Fill = { name: string; rows: number; page: string };

/**
 * When the words about a job were written (agent_jobs.written_at), for older rows: `summarized_at`,
 * which is what told a team agent the words until then, so each agent keeps exactly the names it
 * had. Closed words had a time long ago and were told all the same: they get 1999, the oldest time
 * agent_job_told does not take for closed. Only rows with words. After the sql/ files, so closing
 * statements already write the column. agent_job_words_at (sql/428-agent-summaries.sql) has the
 * same expression, so a row not yet reached answers the same (agent-job-written-at.test.ts).
 */
export const JOB_WRITTEN_AT: Fill = {
  name: 'agent_jobs.written_at',
  rows: 1000,
  page: `
    with page as (
      select j.id from agent_jobs j where j.id > $1::uuid order by j.id limit $2::int),
    old as (
      select j.id from agent_jobs j
       where j.id in (select id from page) and j.written_at is null and j.summarized_at is not null
         and num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
       order by j.id for no key update),
    filled as (
      update agent_jobs j set written_at = greatest(j.summarized_at, timestamptz '1999-01-01')
        from old where j.id = old.id returning 1)
    select (select id::text from page order by id desc limit 1) as last,
           (select count(*)::int from filled) as filled`,
};

/**
 * agent_sessions.seen_slot for older rows: find reads who is there from two slots, so a session
 * without one would be missing until seen again. After the sql/ files, whose trigger writes it from
 * then on. Only rows seen in the last hour: an older one is not there.
 */
export const SEEN_SLOT: Fill = {
  name: 'agent_sessions.seen_slot',
  rows: 1000,
  page: `
    with page as (
      select s.id from agent_sessions s where s.id > $1::uuid order by s.id limit $2::int),
    old as (
      select s.id from agent_sessions s
       where s.id in (select id from page) and s.seen_slot is null
         and s.seen_at >= now() - interval '1 hour'
       order by s.id for no key update),
    filled as (
      update agent_sessions s set seen_slot = floor(extract(epoch from s.seen_at) / 660)
        from old where s.id = old.id returning 1)
    select (select id::text from page order by id desc limit 1) as last,
           (select count(*)::int from filled) as filled`,
};

/** Before every id a row can have: no row's id is all zeros. */
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Runs `fill` unless this database finished it before (FILLS_TABLE). Each page is its own
 * transaction, so a request waits for a page, never the table. A run that stops half way wrote no
 * mark and walks again. The mark is not in a backup that leaves this schema out, so such a restore
 * walks the table once more. Rows that arrive after the mark keep no time and are read as if filled
 * (agent_job_told).
 */
export async function fillOnce(
  client: postgres.Sql,
  lock: LockSchedule,
  fill: Fill,
): Promise<void> {
  await client.unsafe(
    `create table if not exists ${FILLS_TABLE} (name text primary key, done_at timestamptz not null default now())`,
  );
  const [done] = await client.unsafe(`select 1 from ${FILLS_TABLE} where name = $1`, [fill.name]);
  if (done) return;
  type Page = { last: string | null; filled: number };
  let after = FIRST_ID;
  let filled = 0;
  let pages = 0;
  for (;;) {
    const page = await retryingLocks(client, lock, () =>
      client.begin(async (tx) => {
        await tx.unsafe(`set local lock_timeout = ${lock.timeoutMs}`);
        const [row] = await tx.unsafe<Page[]>(fill.page, [after, fill.rows]);
        return row;
      }),
    );
    if (!page?.last) break;
    after = page.last;
    filled += page.filled;
    pages += 1;
  }
  await client.unsafe(`insert into ${FILLS_TABLE} (name) values ($1) on conflict do nothing`, [
    fill.name,
  ]);
  log.info('Filled the rows from before a column', { fill: fill.name, filled, pages });
}

/**
 * SHA-256 over what decides the sql/ step: the files in the order they run and the Drizzle
 * migrations applied. Roles and passwords are made before this step on every run.
 */
async function sqlHash(client: postgres.Sql, folder: string, files: string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file}\0${readFileSync(join(folder, file), 'utf8')}\0`);
  }
  const [state] = await client.unsafe<{ state: string }[]>(
    `select count(*) || ':' || coalesce(max(created_at), 0) as state from drizzle.__drizzle_migrations`,
  );
  hash.update(`drizzle\0${state?.state}`);
  return hash.digest('hex');
}

/**
 * The order the sql/ files run in: by leading number, so `100-x.sql` runs after `99-y.sql`, then by
 * name. A name with no number goes last.
 */
export function sqlFileOrder(files: string[]): string[] {
  const numberOf = (file: string) => {
    const lead = /^\d+/.exec(file);
    return lead ? Number(lead[0]) : Number.POSITIVE_INFINITY;
  };
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...files].sort((a, b) => numberOf(a) - numberOf(b) || byText(a, b));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set');
  }
  await runMigrations(databaseUrl);
  console.log('Migrations applied');
}
