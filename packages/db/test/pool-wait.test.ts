import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { type Caller, closeDb, createDb, type Db, withPrincipal, withUser } from '../src/index.ts';
import { testServerUrl } from '../src/testing.ts';

// DEV-16069: a request that waited a second or more for a database connection leaves one log line,
// so a pool that runs dry (DEV-15109) shows in the logs. One connection: a transaction holding it
// makes the next request wait. No tables are read, so the server's own database will do.
let db: Db;
let printed: MockInstance<typeof console.log>;

/**
 * Opens a pool's one connection, outside withPrincipal so nothing is logged. Opening one counts as
 * a wait, and on a loaded CI runner it can take seconds: a holder that opened it would log a wait
 * line of its own.
 */
async function opened(pool: Db): Promise<Db> {
  await pool.execute(sql`select 1`);
  return pool;
}

beforeAll(async () => {
  db = await opened(createDb(testServerUrl(), { max: 1 }));
});
afterAll(() => closeDb(db));
beforeEach(() => {
  printed = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  printed.mockRestore();
});

const caller = (via: string): Caller => {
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
    via,
    requestId: randomUUID(),
  };
};

/** The wait lines printed so far, parsed. */
const waits = () =>
  printed.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line.message === 'Waited for a database connection');

/**
 * Holds the pool's one connection for `seconds`. Resolves once the holder has it, with `released`
 * for the end of the hold (in an object: an async function returning the promise would wait for it).
 */
async function hold(seconds: number, pool = db): Promise<{ released: Promise<unknown> }> {
  let started = () => {};
  const inside = new Promise<void>((resolve) => {
    started = resolve;
  });
  const released = withPrincipal(pool, caller('rest'), async (tx) => {
    started();
    await tx.execute(sql`select pg_sleep(${seconds})`);
  });
  await inside;
  return { released };
}

it('logs waitMs, the request id, via and the pool when withPrincipal waited 1 s or more', async () => {
  const { released } = await hold(1.2);
  // Two requests in line: when the first gets the connection, the second still waits.
  const first = caller('mcp');
  const second = caller('cli');
  const ran = await Promise.all([
    withPrincipal(db, first, async () => 'first'),
    withPrincipal(db, second, async () => 'second'),
  ]);
  expect(ran).toEqual(['first', 'second']);
  await released;

  const lines = waits();
  // Ids and numbers only: no statement, no parameter, no workspace or principal.
  expect(lines).toEqual([
    {
      level: 'warn',
      time: expect.any(String),
      message: 'Waited for a database connection',
      waitMs: expect.any(Number),
      requestId: first.requestId,
      via: 'mcp',
      poolName: 'shared',
      pool: { connections: 1, opening: 0, idle: 0, leased: 1, waiting: 1 },
    },
    {
      level: 'warn',
      time: expect.any(String),
      message: 'Waited for a database connection',
      waitMs: expect.any(Number),
      requestId: second.requestId,
      via: 'cli',
      poolName: 'shared',
      pool: { connections: 1, opening: 0, idle: 0, leased: 1, waiting: 0 },
    },
  ]);
  for (const line of lines) {
    expect(line.waitMs).toBeGreaterThanOrEqual(1000);
    expect(line.waitMs).toBeLessThan(10_000);
  }
});

it('logs the wait of withUser with its request id', async () => {
  const { released } = await hold(1.2);
  const who = { principalId: randomUUID(), requestId: randomUUID() };
  await withUser(db, who, async () => null);
  await released;

  const [line, ...more] = waits();
  expect(more).toEqual([]);
  expect(line).toMatchObject({ requestId: who.requestId, pool: { connections: 1, leased: 1 } });
  expect(line?.waitMs).toBeGreaterThanOrEqual(1000);
  expect(line).not.toHaveProperty('via');
});

it("names the pool it waited for: 'long' for the API's pool of long jobs (DEV-17150)", async () => {
  const long = createDb(testServerUrl(), { max: 1, name: 'long' });
  try {
    await opened(long);
    const { released } = await hold(1.2, long);
    await withPrincipal(long, caller('rest'), async () => null);
    await released;
    expect(waits()).toMatchObject([{ poolName: 'long', pool: { connections: 1, leased: 1 } }]);
  } finally {
    await closeDb(long);
  }
});

it('logs nothing for a request that got its connection at once, or waited under a second', async () => {
  await withPrincipal(db, caller('rest'), async (tx) => tx.execute(sql`select 1`));
  const { released } = await hold(0.3);
  const asked = performance.now();
  await withPrincipal(db, caller('rest'), async () => null);
  expect(performance.now() - asked).toBeGreaterThanOrEqual(250); // it did wait for the holder
  await released;
  expect(waits()).toEqual([]);
});
