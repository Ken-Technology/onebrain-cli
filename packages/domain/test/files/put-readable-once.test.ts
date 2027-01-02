// DEV-35560 (db/sql/437-readable-version-bump.sql): a new version of a file that exists works its
// writer's readable folders out once. The update that ends the write sets only current_version and
// updated_at, which the readable set does not read, and used to mark the transaction all the same
// (342-readable-after-write.sql): every policy behind it then computed the set again, each time it
// asked. Counted where a transaction has one snapshot (REPEATABLE READ), so a computation here is
// one the write itself caused, and not another transaction's commit between two statements.
import { createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import type { Ctx } from '../../src/index.ts';
import { type Fixture, setup } from '../search/fixture.ts';

const PATH = 'docs/once.md';
let fx: Fixture;
let db: Ctx['db'];

const put = (body: string, baseVersion: number) =>
  putFile({ ...fx.ctx, db }, fx.asA, { path: PATH, body, baseVersion });

beforeAll(async () => {
  fx = await setup();
  const [row] = await fx.admin.execute<{ name: string }>(sql`select current_database() as name`);
  // For the connection opened below: Postgres counts each call, and a transaction has one snapshot.
  await fx.admin.execute(sql.raw(`alter database ${row?.name} set track_functions = 'all'`));
  await fx.admin.execute(
    sql.raw(`alter database ${row?.name} set default_transaction_isolation = 'repeatable read'`),
  );
  db = createDb(fx.database.appUrl, { max: 1 });
  await put('One.\n', 0); // the file, and the one connection
}, 120_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await fx?.close();
});

/** How often Postgres computed a readable set so far, over every connection. */
const computed = async () => {
  await db.execute(sql`select pg_stat_force_next_flush()`);
  const [row] = await fx.admin.execute<{ calls: number }>(sql`
    select coalesce(sum(calls), 0)::int as calls from pg_stat_user_functions
     where funcname = 'readable_node_ids_now'`);
  return Number(row?.calls);
};

it('a new version of a file that exists computes the readable set once', async () => {
  expect(await db.execute(sql`show transaction_isolation`)).toEqual([
    { transaction_isolation: 'repeatable read' },
  ]);
  const before = await computed();
  const file = await put('Two.\n', 1);
  expect(file.version).toBe(2);
  // With 342's trigger alone: 9.
  expect((await computed()) - before).toBe(1);
});
