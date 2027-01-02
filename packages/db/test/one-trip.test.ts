import { randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer, type Server } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  PREPARED,
  type Tx,
  withPrincipal,
} from '../src/index.ts';
import { testServerUrl } from '../src/testing.ts';

// DEV-34192: a statement with a string parameter takes one trip to the server, not two. The trips
// are counted on the wire, by a relay between the driver and Postgres: the client sending again
// after the server answered is one more trip, whatever the messages are. A driver update that
// brings the second trip back fails here. No tables are read, so the server's own database will do.
let relay: Server;
let connections = 0;
let trips = 0;
let db: Db;

const relayUrl = () => {
  const url = new URL(testServerUrl());
  url.hostname = '127.0.0.1';
  url.port = String((relay.address() as AddressInfo).port);
  return url.href;
};

beforeAll(async () => {
  const target = new URL(testServerUrl());
  relay = createServer((client) => {
    connections += 1;
    const server = connect(Number(target.port || 5432), target.hostname);
    let answered = true;
    client.on('data', () => {
      if (answered) trips += 1;
      answered = false;
    });
    server.on('data', () => {
      answered = true;
    });
    client.on('error', () => server.destroy());
    server.on('error', () => client.destroy());
    client.pipe(server).pipe(client);
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  db = createDb(relayUrl(), { max: 1 });
  await db.execute(sql`select 1`); // opens the pool's one connection: signing in takes trips too
});
afterAll(async () => {
  await closeDb(db);
  await new Promise((resolve) => relay.close(resolve));
});

/** The trips to the server `fn` took. */
async function tripsOf(fn: () => Promise<unknown>): Promise<number> {
  const before = trips;
  await fn();
  return trips - before;
}

const caller = (): Caller => {
  const principalId = randomUUID();
  return {
    principalId,
    kind: 'user',
    displayName: 'Test User',
    email: 'user@test',
    workspaceId: randomUUID(),
    workspaceSlug: 'kenso',
    role: 'admin',
    ownerPrincipalId: null,
    actsAs: principalId,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
    requestId: randomUUID(),
  };
};

const oneUuid = (on: Db | Tx) => on.execute(sql`select ${randomUUID()}::uuid as id`);
const uuidAndInteger = (on: Db | Tx) =>
  on.execute(sql`select ${randomUUID()}::uuid as id, ${7}::int as n`);

describe('a statement with a string parameter takes one trip', () => {
  it('outside a transaction', async () => {
    expect(await tripsOf(() => oneUuid(db))).toBe(1);
    expect(await tripsOf(() => uuidAndInteger(db))).toBe(1);
  });

  it('inside withPrincipal, whose own settings take one too', async () => {
    const all = await tripsOf(() =>
      withPrincipal(db, caller(), async (tx) => {
        expect(await tripsOf(() => oneUuid(tx))).toBe(1);
        expect(await tripsOf(() => uuidAndInteger(tx))).toBe(1);
      }),
    );
    expect(all).toBe(5); // begin, the settings, the two above, commit
  });

  it('in a nested transaction, and in one inside that', async () => {
    await db.transaction((tx) =>
      tx.transaction(async (nested) => {
        expect(await tripsOf(() => oneUuid(nested))).toBe(1);
        expect(await tripsOf(() => uuidAndInteger(nested))).toBe(1);
        await nested.transaction(async (deeper) => {
          expect(await tripsOf(() => oneUuid(deeper))).toBe(1);
        });
      }),
    );
  });

  it('as the first one of a pool, on the one connection it opens', async () => {
    const fresh = createDb(relayUrl(), { max: 1 });
    try {
      const before = connections;
      await oneUuid(fresh);
      expect(connections - before).toBe(1);
    } finally {
      await closeDb(fresh);
    }
  });
});

// DEV-35179: Postgres took 7 ms to plan the statement that ranks memories, and 1 to run it.
describe('a prepared statement', () => {
  const rowsOf = (tx: Tx, ids: string[]) =>
    tx.execute<{ id: string; n: number }>(
      sql`select id, n from prepared_kept where id = any(${`{${ids.join(',')}}`}::uuid[]) order by n ${PREPARED}`,
    );
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const all = ids.map((id, n) => ({ id, n }));
  beforeAll(async () => {
    // Of this connection alone, the pool's only one.
    await db.execute(sql`create temp table prepared_kept (id uuid primary key, n int)`);
    for (const { id, n } of all) {
      await db.execute(sql`insert into prepared_kept values (${id}, ${n})`);
    }
  });

  it('is one trip, the first time too, and answers what it is asked each time', async () => {
    // Past the five runs after which Postgres may keep the plan.
    for (let run = 0; run < 8; run += 1) {
      await withPrincipal(db, caller(), async (tx) => {
        const from = run % 3;
        let rows: unknown;
        const took = await tripsOf(async () => {
          rows = await rowsOf(tx, ids.slice(from));
        });
        expect([took, rows]).toEqual([1, all.slice(from)]);
        expect(await rowsOf(tx, [])).toEqual([]);
      });
    }
    const [seen] = await db.execute<{ kept: number }>(
      sql`select count(*)::int as kept from pg_prepared_statements where statement like '%prepared_kept%'`,
    );
    expect(seen).toEqual({ kept: 1 });
  });

  it('works on after its transaction was undone, and after its table has a new column', async () => {
    const undone = db.transaction(async (tx) => {
      await tx.execute(sql`select ${1}::int + n as more from prepared_kept order by n ${PREPARED}`);
      throw new Error('undone');
    });
    await expect(undone).rejects.toThrow('undone');
    const more = () =>
      db.transaction((tx) =>
        tx.execute(sql`select ${1}::int + n as more from prepared_kept order by n ${PREPARED}`),
      );
    expect(await more()).toEqual([{ more: 1 }, { more: 2 }, { more: 3 }]);
    await db.execute(sql`alter table prepared_kept add column later text`);
    expect(await more()).toEqual([{ more: 1 }, { more: 2 }, { more: 3 }]);
    expect(await db.transaction((tx) => rowsOf(tx, ids))).toEqual(all);
  });
});

it('leaves db.$client, the raw postgres.js client, as it is: it asks for the types first', async () => {
  expect(await tripsOf(() => db.$client.unsafe('select $1::uuid', [randomUUID()]))).toBe(2);
});

const kept = pgTable('one_trip_kept', {
  id: uuid().primaryKey(),
  data: jsonb(),
  body: text(),
});

/** Writes one row through Drizzle and reads it back, in a table that ends with the transaction. */
function writtenAndRead(row: { data?: unknown; body?: string }) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`create temp table one_trip_kept (id uuid primary key, data jsonb, body text) on commit drop`,
    );
    const id = randomUUID();
    await tx.insert(kept).values({ id, ...row });
    const [read] = await tx
      .select({
        body: kept.body,
        json: sql<string>`${kept.data}::text`,
        type: sql<string>`jsonb_typeof(${kept.data})`,
      })
      .from(kept)
      .where(eq(kept.id, id));
    return read;
  });
}

describe('a value is stored as it was given', () => {
  it.each([
    ['an object', { a: 1, b: { c: ['x', null, true] } }, 'object'],
    ['an array', [1, 'two', { three: 3 }], 'array'],
    ['a string', 'plain "quoted" \\ text', 'string'],
    ['a string that looks like JSON', '{"a": 1}', 'string'],
  ])('jsonb: %s', async (_name, data, type) => {
    const read = await writtenAndRead({ data });
    expect(read?.type).toBe(type);
    expect(JSON.parse(read?.json ?? '')).toEqual(data);
  });

  it.each([
    ['quotes', `it's "quoted" $1 $$ ; --`],
    ['backslashes', '\\ \\n \\x41 \\\\'],
    ['emoji', '🧠 👩‍👩‍👧 é'],
    ['nothing', ''],
    ['1 MB', 'é🧠\\"\n'.repeat(100_000)],
  ])('text: %s', async (_name, body) => {
    // Not toEqual: a difference in the 1 MB text would print all of it.
    expect((await writtenAndRead({ body }))?.body === body).toBe(true);
  });

  it('text with a null byte is refused', async () => {
    await expect(writtenAndRead({ body: 'a\0b' })).rejects.toMatchObject({
      cause: { code: '22021' },
    });
  });
});
