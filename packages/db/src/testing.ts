import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { rolePasswords } from '@onebrain/core';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { closeDb, createDb, type Db, type Tx } from './client.ts';
import { runMigrations } from './migrate.ts';

/**
 * The server tests use: DATABASE_URL, or the docker-compose Postgres on 127.0.0.1:54329 with the
 * password docker-compose.yml reads from ONEBRAIN_LOCAL_DB_PASSWORD. Its user is the server's
 * admin: a superuser, or a role with CREATEROLE, CREATEDB and BYPASSRLS, as a cloud's
 * database service gives. The
 * migrate step gives such an admin the owner role's privileges, so connect('admin') reads and
 * writes every table either way.
 */
export function testServerUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const password = process.env.ONEBRAIN_LOCAL_DB_PASSWORD;
  if (!password) {
    throw new Error(
      'Set ONEBRAIN_LOCAL_DB_PASSWORD to the password of the docker-compose Postgres, or DATABASE_URL (README, "Check it")',
    );
  }
  return `postgres://onebrain:${encodeURIComponent(password)}@127.0.0.1:${process.env.ONEBRAIN_LOCAL_DB_PORT || 54329}/onebrain`;
}

/** The most connections one test pool opens. Many test files share one server. */
export const TEST_POOL_MAX = 3;

/**
 * The name of the test run's template, a migrated database every other test database is a copy
 * of. The root vitest.config.ts's global setup (packages/db/test/support/template-run.ts) sets it
 * to a new name each run and drops that database when the run ends. Where it is unset (a script,
 * the browser tests' stack), each test database is migrated on its own, as before.
 */
export const TEMPLATE_VARIABLE = 'ONEBRAIN_TEST_TEMPLATE';
/**
 * A file each test process that copies the template writes first, so the run's end knows whether
 * there is a template to drop: a run that asks for no database connects to no Postgres.
 */
export const TEMPLATE_MARK_VARIABLE = 'ONEBRAIN_TEST_TEMPLATE_MARK';

/** A new name for a run's template. */
export function newTemplateName(): string {
  return `onebrain_test_template_${randomBytes(6).toString('hex')}`;
}

export type TestDatabase = {
  url: string; // admin connection to the new database
  appUrl: string; // same database as onebrain_app
  workerUrl: string; // same database as onebrain_worker
  loopUrl: string; // same database as onebrain_loop
  /** A pool of at most TEST_POOL_MAX connections as that role. drop() closes it. */
  connect(role: 'admin' | 'app' | 'worker' | 'loop'): Db;
  /** Closes every pool connect() opened, then drops the database. */
  drop(): Promise<void>;
};

const quiet = { max: 1, onnotice: () => {} };

/** `serverUrl` on database `name`, as `user` when one is given. */
function urlOf(serverUrl: string, name: string, user?: string, password?: string): string {
  const target = new URL(serverUrl);
  target.pathname = `/${name}`;
  if (user && password) {
    target.username = user;
    target.password = password;
  }
  return target.href;
}

/**
 * Creates an empty, migrated database for one test file. The server is the one in DATABASE_URL,
 * or the docker-compose Postgres when that is unset. Open connections with `connect`, which keeps
 * each pool small: many test files share one Postgres. Call `drop` after.
 *
 * In a run with a template (TEMPLATE_VARIABLE) the database is a copy of it, 0.1 to 0.5 s instead
 * of 1.6 to 6 s for a migration. A copy has the same tables, policies, roles' grants, extensions,
 * pg-boss rows and stored hash of the sql/ files, and the same ids of tables and other objects as
 * every other copy: a test that reads pg_locks, which the whole server shares, filters it by
 * database. `migrate: true` migrates this database itself, for a test of the migration.
 */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  const serverUrl = testServerUrl();
  const passwords = rolePasswords([serverUrl]);
  const name = `onebrain_test_${randomBytes(6).toString('hex')}`;
  const template = options.migrate ? undefined : process.env[TEMPLATE_VARIABLE] || undefined;
  if (template) await templateReady(serverUrl, template);
  const admin = postgres(serverUrl, quiet);
  try {
    await admin.unsafe(
      template ? `create database ${name} template ${template}` : `create database ${name}`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }

  const url = urlOf(serverUrl, name);
  const appUrl = urlOf(serverUrl, name, 'onebrain_app', passwords.ONEBRAIN_APP_DB_PASSWORD);
  const workerUrl = urlOf(
    serverUrl,
    name,
    'onebrain_worker',
    passwords.ONEBRAIN_WORKER_DB_PASSWORD,
  );
  const loopUrl = urlOf(serverUrl, name, 'onebrain_loop', passwords.ONEBRAIN_LOOP_DB_PASSWORD);

  const pools: Db[] = [];
  const connect = (role: 'admin' | 'app' | 'worker' | 'loop') => {
    const db = createDb({ admin: url, app: appUrl, worker: workerUrl, loop: loopUrl }[role], {
      max: TEST_POOL_MAX,
    });
    pools.push(db);
    return db;
  };
  const drop = async () => {
    await Promise.all(pools.splice(0).map((db) => closeDb(db)));
    const client = postgres(serverUrl, quiet);
    try {
      await client.unsafe(`drop database if exists ${name} with (force)`);
    } finally {
      await client.end({ timeout: 5 });
    }
  };

  try {
    if (template) {
      await grantOnDatabase(serverUrl, name);
    } else {
      await runMigrations(url);
    }
  } catch (error) {
    await drop();
    throw error;
  }
  return { url, appUrl, workerUrl, loopUrl, connect, drop };
}

/**
 * The privileges on the database itself, which the migrate step sets (packages/db/src/migrate.ts)
 * and a copy does not take from its template: the owner role may create schemas, and no role may
 * create temporary tables. packages/db/test/testing.test.ts holds a copy's to its template's.
 */
async function grantOnDatabase(serverUrl: string, name: string): Promise<void> {
  const admin = postgres(serverUrl, quiet);
  try {
    await admin.unsafe(`grant create on database ${name} to onebrain_owner;
      revoke temporary on database ${name} from public;`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** The templates this process found or built, by server and name: a test file asks once. */
const templates = new Map<string, Promise<void>>();

function templateReady(serverUrl: string, template: string): Promise<void> {
  const key = `${serverUrl} ${template}`;
  let ready = templates.get(key);
  if (!ready) {
    const mark = process.env[TEMPLATE_MARK_VARIABLE];
    if (mark) writeFileSync(mark, '');
    ready = buildTemplate(serverUrl, template);
    templates.set(key, ready);
    ready.catch(() => templates.delete(key)); // the next database tries again
  }
  return ready;
}

/**
 * Makes `template` unless it is there already: a migrated database that takes no connections, so
 * no test is in it when a test file copies it. Autovacuum may be: it goes where no connection is
 * allowed, and Postgres sends it away before it copies. Test files run in several
 * processes at once, so the builders take turns under an advisory lock on the server's own
 * database. The first migrates `<template>_build` and renames it only when the migration is over,
 * so a database named `template` is always complete. One stopped half way (killed, or its
 * migration failed) leaves `<template>_build`, which is never copied: the next builder drops it
 * and starts again, or the run's end drops it (dropTemplate). `migrate` is for tests.
 */
export async function buildTemplate(
  serverUrl: string,
  template: string,
  migrate: (url: string) => Promise<void> = runMigrations,
): Promise<void> {
  const building = `${template}_build`;
  const server = postgres(serverUrl, quiet);
  try {
    const session = await server.reserve();
    const built = async () =>
      (await session`select 1 from pg_database where datname = ${template}`).length > 0;
    try {
      if (await built()) return;
      await session`select pg_advisory_lock(hashtextextended(${template}, 0))`;
      try {
        if (await built()) return;
        await session.unsafe(`drop database if exists ${building} with (force)`);
        await session.unsafe(`create database ${building}`);
        await session.unsafe(
          `comment on database ${building} is 'A template of a One Brain test run, made ${new Date().toISOString()}. The run drops it when it ends.'`,
        );
        await migrate(urlOf(serverUrl, building));
        await session.unsafe(`alter database ${building} allow_connections false`);
        await session.unsafe(`alter database ${building} rename to ${template}`);
      } finally {
        await session`select pg_advisory_unlock(hashtextextended(${template}, 0))`;
      }
    } finally {
      session.release();
    }
  } finally {
    await server.end({ timeout: 5 });
  }
}

/**
 * Drops `template` and what a builder stopped half way left of it: the two names buildTemplate
 * makes for it, and nothing else. The run's end calls it, when no test file runs any more.
 */
export async function dropTemplate(serverUrl: string, template: string): Promise<void> {
  const server = postgres(serverUrl, quiet);
  try {
    for (const name of [`${template}_build`, template]) {
      await server.unsafe(`drop database if exists ${name} with (force)`);
    }
  } finally {
    await server.end({ timeout: 5 });
  }
}

/** Asks a statement without parameters, in the transaction it is given for. */
export type Ask = (statement: string) => Promise<Record<string, unknown>[]>;
/** A statement as it goes to Postgres. */
export type Sent = { sql: string; params: unknown[] };

/**
 * `db` with something added to each transaction of the product's own code: a setting that a test's
 * small tables need, or a look at what was read. `start` asks first of all, `end` right before the
 * commit, and `seen` is told every other statement. It covers both ways into a transaction:
 * db.transaction, and the connection withPrincipalReading reserves, whose BEGIN and COMMIT go out
 * with other statements. A test that only stood in for db.transaction would no longer reach a search.
 */
export function eachTransaction(
  db: Db,
  {
    start,
    end,
    seen,
  }: { start: (ask: Ask) => unknown; end?: (ask: Ask) => unknown; seen?: (sent: Sent) => void },
): Db {
  const dialect = new PgDialect({ casing: 'snake_case' });
  const watched = (tx: Tx): Tx =>
    seen
      ? new Proxy(tx, {
          get: (inner, key) =>
            key === 'execute'
              ? (query: SQL) => {
                  seen(dialect.sqlToQuery(query));
                  return inner.execute(query);
                }
              : Reflect.get(inner, key, inner),
        })
      : tx;
  const transaction = ((fn, config) =>
    db.transaction(async (tx) => {
      const ask: Ask = async (statement) => [...(await tx.execute(sql.raw(statement)))];
      await start(ask);
      const result = await fn(watched(tx));
      await end?.(ask);
      return result;
    }, config)) as Db['transaction'];

  const plain = (param: unknown) =>
    typeof param === 'object' && param !== null && 'value' in param ? param.value : param;
  const reserve = async () => {
    const reserved = await db.$client.reserve();
    const ask: Ask = async (statement) => [...(await reserved.unsafe(statement))];
    let started: Promise<unknown> = Promise.resolve();
    return new Proxy(reserved, {
      get: (inner, key) => {
        if (key === 'unsafe') {
          return (text: string, params: never[] = [], ...options: []) => {
            const query = inner.unsafe(text, params, ...options);
            if (text === 'begin') {
              const execute = query.execute.bind(query);
              query.execute = () => {
                const begun = execute();
                started = Promise.resolve(start(ask)); // behind the begin, and before all the rest
                started.catch(() => {}); // awaited before the end
                return begun;
              };
            } else if (text !== 'commit' && text !== 'rollback') {
              seen?.({ sql: text, params: params.map(plain) });
            }
            return query;
          };
        }
        if (key === 'batch') {
          return async (queries: Parameters<typeof inner.batch>[0]) => {
            await started;
            await end?.(ask);
            return inner.batch(queries);
          };
        }
        return Reflect.get(inner, key, inner);
      },
    });
  };
  const client = new Proxy(db.$client, {
    get: (inner, key) => (key === 'reserve' ? reserve : Reflect.get(inner, key, inner)),
  });
  return new Proxy(db, {
    get: (inner, key) =>
      key === 'transaction'
        ? transaction
        : key === '$client'
          ? client
          : Reflect.get(inner, key, inner),
  });
}
