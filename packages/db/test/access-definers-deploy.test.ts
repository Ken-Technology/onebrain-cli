// The deploy that gives forgotten_memories its access_keys (sql/373-access-definers.sql) while
// people save (DEV-32611). A save reads memories and then the forgets, the loop the other way
// round, and the same deploy changes memories too: it may hold neither of the two while it waits
// for the other, or a request that holds the other one is ended as a deadlock.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations, type Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let admin: Sql;

const LOCKS = { timeoutMs: 5_000, attempts: 14, retryWaitMs: 50, maxRetryWaitMs: 200 };

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waited 20 seconds for a lock wait');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const hasColumn = async () =>
  (
    await admin`
      select 1 from information_schema.columns
       where table_name = 'forgotten_memories' and column_name = 'access_keys'`
  ).length === 1;
/**
 * Whether somebody waits for a lock on this table in this database: pg_locks is the whole server's,
 * and copies of the run's template share the ids of their tables.
 */
const isWaitedFor = async (table: string) =>
  (
    await admin`
      select 1 from pg_locks where relation = ${table}::regclass and not granted
         and database = (select oid from pg_database where datname = current_database())`
  ).length > 0;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
}, 120_000);
afterAll(() => database?.drop());
// Back to a database the change has not reached: it makes the column and its trigger on memories.
beforeEach(async () => {
  await admin.unsafe(`
    drop trigger memories_access_forgotten on memories;
    alter table forgotten_memories drop column access_keys;
    delete from onebrain_deploy.sql_files;`);
});

describe('the deploy that adds forgotten_memories.access_keys', () => {
  it.each([
    ['memories', 'forgotten_memories'],
    ['forgotten_memories', 'memories'],
  ])(
    'lets a request that has read %s read %s too',
    async (first, second) => {
      const requests = database.connect('admin').$client;
      const request = await requests.reserve();
      let deploy: Promise<void> = Promise.resolve();
      try {
        await request`begin`;
        await request.unsafe(`select count(*) from ${first}`);
        deploy = runMigrations(database.url, LOCKS);
        deploy.catch(() => {}); // awaited below
        await until(() => isWaitedFor(first));
        // Under the second after which Postgres looks for a deadlock.
        await request`set local lock_timeout = '900ms'`;
        const [row] = await request.unsafe(`select count(*)::int as n from ${second}`);
        expect(row?.n).toBe(0);
        await request`commit`;
      } finally {
        await request`rollback`;
        request.release();
        await deploy;
      }
      expect(await hasColumn()).toBe(true);
    },
    60_000,
  );
});
