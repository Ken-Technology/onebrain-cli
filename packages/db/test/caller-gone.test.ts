import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Caller, closeDb, createDb, type Db, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase, testServerUrl } from '../src/testing.ts';

// DEV-33138: `onebrain recall` gives up after 1.5 s, and a search it left would run on for seconds, on a
// connection and a processor that others wait for. Once its caller has gone, a request starts no
// statement more. It never cancels the one that runs: Postgres cancels by connection, so a cancel that
// comes late ends the next request's statement on it (in a test, 43 to 73 of 400 waiting callers on a
// pool of one, 1 to 2 of 5,000 on ten). One connection here, so the next request meets the one the
// caller left. No tables are read, so the server's own database will do.
let db: Db;
let other: Db;
const principalId = randomUUID();
const caller: Caller = {
  principalId,
  kind: 'user',
  displayName: 'Test User',
  email: 'user@test',
  workspaceId: randomUUID(),
  workspaceSlug: 'kenso',
  role: 'admin',
  ownerPrincipalId: null,
  actsAs: principalId,
  scopes: ['read'],
  pathPrefix: null,
  via: 'cli',
  requestId: randomUUID(),
};
const MARK = `caller gone ${randomUUID()}`;
const sleep = sql.raw(`select pg_sleep(1.5) /* ${MARK} */`);

beforeAll(async () => {
  db = createDb(testServerUrl(), { max: 1 });
  other = createDb(testServerUrl(), { max: 1 });
  await db.execute(sql`select 1`);
});
afterAll(() => Promise.all([closeDb(db), closeDb(other)]));

/** How many statements with MARK the server runs. */
const running = async () => {
  const rows = await other.execute(sql`
    select 1 from pg_stat_activity
     where state = 'active' and pid <> pg_backend_pid() and query like ${`%${MARK}%`}`);
  return rows.length;
};

describe('a request whose caller has gone', () => {
  it('lets the statement that runs finish, starts no other, and its connection serves the next request', async () => {
    const gone = new AbortController();
    const steps: string[] = [];
    const left = withPrincipal(
      db,
      caller,
      async (tx) => {
        steps.push('began');
        await tx.execute(sleep);
        steps.push('slept');
        await tx.execute(sql`select 1`);
        steps.push('went on');
      },
      undefined,
      gone.signal,
    );
    while ((await running()) === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    const at = performance.now();
    gone.abort('Client connection prematurely closed.');
    // The request behind it on the one connection: a cancel sent for the caller who left would end it.
    const next = withPrincipal(db, caller, (tx) =>
      tx.execute<{ who: string }>(
        sql`select current_setting('app.principal_id') as who, pg_sleep(0.3)`,
      ),
    );
    await expect(left).rejects.toMatchObject({ name: 'AbortError' });
    expect(performance.now() - at).toBeLessThan(5_000);
    // The sleep was not cut short, and nothing came after it.
    expect(steps).toEqual(['began', 'slept']);
    expect(await running()).toBe(0);
    expect((await next)[0]?.who).toBe(principalId);
  });

  it('runs no statement more after it left between two', async () => {
    const gone = new AbortController();
    const work = withPrincipal(
      db,
      caller,
      async (tx) => {
        await tx.execute(sql`select 1`);
        gone.abort();
        return tx.execute(sql`select 2`);
      },
      undefined,
      gone.signal,
    );
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('gives any other error as it is, and a savepoint inside it works', async () => {
    const { signal } = new AbortController();
    const failing = withPrincipal(
      db,
      caller,
      (tx) => tx.execute(sql`select 1 / 0`),
      undefined,
      signal,
    );
    await expect(failing).rejects.toMatchObject({ cause: { code: '22012' } });
    const inner = await withPrincipal(
      db,
      caller,
      (tx) => tx.transaction((nested) => nested.execute<{ n: number }>(sql`select 7 as n`)),
      undefined,
      signal,
    );
    expect(inner[0]?.n).toBe(7);
  });

  it('starts no statement in a savepoint either, and none before its first', async () => {
    const gone = new AbortController();
    const steps: string[] = [];
    const inside = withPrincipal(
      db,
      caller,
      (tx) =>
        tx.transaction(async (nested) => {
          await nested.execute(sql`select 1`);
          steps.push('first');
          gone.abort();
          await nested.execute(sql`select 2`);
          steps.push('second');
        }),
      undefined,
      gone.signal,
    );
    await expect(inside).rejects.toMatchObject({ name: 'AbortError' });
    expect(steps).toEqual(['first']);
    // Gone before it began: not even the settings are sent.
    const never = withPrincipal(
      db,
      caller,
      async () => {
        steps.push('began');
      },
      undefined,
      gone.signal,
    );
    await expect(never).rejects.toMatchObject({ name: 'AbortError' });
    expect(steps).toEqual(['first']);
    const [row] = await withPrincipal(db, caller, (tx) =>
      tx.execute<{ n: number }>(sql`select 3 as n`),
    );
    expect(row?.n).toBe(3);
  });
});

// Saves and searches mixed on one pool, with callers of searches leaving at random moments. Whoever
// stayed gets an answer, and a save is whole: before, the cancel sent for a caller who had left ended
// the statement of whoever had the connection next, with 57014.
describe.each([1, 10])('3,000 requests on a pool of %i, with callers leaving at random', (max) => {
  const REQUESTS = 3_000;
  /** Requests in flight at once: more than either pool holds, so each connection goes from one to the next. */
  const LANES = 40;
  let database: TestDatabase;
  let pool: Db;
  let admin: Db;
  // A seeded generator, so a failure can be run again.
  let state = 33138 + max;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  beforeAll(async () => {
    database = await createTestDatabase();
    admin = database.connect('admin');
    // Tables of this test alone, in its own database, written as the owner.
    await admin.execute(sql`create table gone_saves (save uuid not null, part integer not null)`);
    await admin.execute(
      sql`create table gone_searches (search uuid not null, part integer not null)`,
    );
    pool = createDb(database.url, { max });
    await pool.execute(sql`select 1`);
    // 40 callers on one connection wait over a second each, and each such wait is a log line.
    vi.spyOn(console, 'log').mockImplementation(() => {});
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    if (pool) await closeDb(pool);
    await database?.drop();
  });

  /** A save: two rows, with a statement between them. No signal: nobody may cut it. */
  const save = (id: string) =>
    withPrincipal(pool, caller, async (tx) => {
      await tx.execute(sql`insert into gone_saves values (${id}, 1)`);
      await tx.execute(sql`select pg_sleep(0.002), count(*) from gone_saves`);
      await tx.execute(sql`insert into gone_saves values (${id}, 2)`);
    });
  /**
   * A search: it reads, then writes what it showed, as search() writes its uses and its audit event.
   * `began` is called when its transaction has its connection.
   */
  const search = (id: string, signal: AbortSignal, began: () => void) =>
    withPrincipal(
      pool,
      caller,
      async (tx) => {
        began();
        await tx.execute(sql`select pg_sleep(0.003), count(*) from gone_saves`);
        await tx.execute(sql`insert into gone_searches values (${id}, 1)`);
        await tx.execute(sql`select pg_sleep(0.002)`);
        await tx.execute(sql`insert into gone_searches values (${id}, 2)`);
      },
      undefined,
      signal,
    );

  it('fails nobody who stayed, cuts no save, and keeps all or nothing of a search', async () => {
    type Outcome = { id: string; kind: 'save' | 'search'; left: boolean; error?: unknown };
    const outcomes: Outcome[] = [];
    let next = 0;
    const lane = async () => {
      while (next < REQUESTS) {
        next += 1;
        const id = randomUUID();
        if (random() < 0.4) {
          const error = await save(id).then(
            () => undefined,
            (e: unknown) => e,
          );
          outcomes.push({ id, kind: 'save', left: false, error });
          continue;
        }
        const gone = new AbortController();
        // Half of them leave: one in ten of those while it still waits for a connection, the others
        // at any moment of its statements, from the first to past the last, where the next request
        // already has the connection.
        const leaves = random() < 0.5;
        const [early, after] = [random() < 0.1, random() * 14];
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (leaves && early) timer = setTimeout(() => gone.abort(), after);
        const error = await search(id, gone.signal, () => {
          if (leaves && !early) timer = setTimeout(() => gone.abort(), after);
        }).then(
          () => undefined,
          (e: unknown) => e,
        );
        clearTimeout(timer);
        outcomes.push({ id, kind: 'search', left: leaves, error });
      }
    };
    await Promise.all(Array.from({ length: LANES }, lane));

    expect(outcomes).toHaveLength(REQUESTS);
    const describeError = (e: unknown) =>
      `${(e as Error).name}: ${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message}`;
    // Nobody who stayed failed: every save, and every search whose caller waited for it.
    const failed = outcomes.filter((o) => !o.left && o.error !== undefined);
    expect(failed.map((o) => `${o.kind} ${describeError(o.error)}`)).toEqual([]);
    // A caller who left got an AbortError or, when it was done before they left, nothing.
    const odd = outcomes.filter(
      (o) => o.left && o.error !== undefined && (o.error as Error).name !== 'AbortError',
    );
    expect(odd.map((o) => describeError(o.error))).toEqual([]);
    const cut = outcomes.filter((o) => o.left && o.error !== undefined).length;
    expect(cut).toBeGreaterThan(100);

    const parts = async (table: string, column: string) => {
      const rows = await admin.execute<{ id: string; parts: number }>(
        sql.raw(`select ${column} as id, count(*)::int as parts from ${table} group by 1`),
      );
      return new Map(rows.map((row) => [row.id, row.parts]));
    };
    // Every save is whole, and there are as many as were made.
    const saved = await parts('gone_saves', 'save');
    const saves = outcomes.filter((o) => o.kind === 'save');
    expect(saves.length).toBeGreaterThan(1_000);
    expect(saved.size).toBe(saves.length);
    expect([...saved.values()].filter((n) => n !== 2)).toEqual([]);
    // A search that answered kept both its rows, one that did not kept none.
    const searched = await parts('gone_searches', 'search');
    for (const o of outcomes.filter((one) => one.kind === 'search')) {
      expect(searched.get(o.id) ?? 0).toBe(o.error === undefined ? 2 : 0);
    }
  }, 600_000);
});
