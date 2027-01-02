// DEV-33894: withPrincipalReading sends BEGIN with what it reads first and COMMIT with its last
// statements. In every other way it is the transaction withPrincipal opens.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Caller,
  createDb,
  type Db,
  type Tx,
  together,
  withPrincipal,
  withPrincipalReading,
} from '../src/index.ts';
import { createTestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let admin: Db;
let db: Db; // one connection: what it leaves behind, the next transaction on it would meet
let caller: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  db = createDb(database.appUrl, { max: 1 });
  caller = await seed(admin, 'reading');
}, 120_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await database?.drop();
});

const event = (action: string) => sql`
  insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id, via)
  values (${caller.workspaceId}::uuid, ${caller.principalId}::uuid, ${action}, 'test', 'r', 'rest')`;
const events = async (action: string) =>
  (await admin.execute(sql`select 1 from audit_events where action = ${action}`)).length;
const nothing = async () => undefined;
/** What the next transaction finds on the connection: no scope of the one before, and none open. */
const isClean = async () => {
  const [row] = await db.execute<{ ws: string | null }>(
    sql`select nullif(current_setting('app.workspace_id', true), '') as ws`,
  );
  expect(row?.ws).toBeNull();
};

it('reads inside the scope, and the answers of the last statements are of a committed transaction', async () => {
  const scope = sql`select app_workspace_id() as ws, app_principal_id() as me,
                           pg_current_xact_id_if_assigned() as id`;
  const inside = await withPrincipal(db, caller, (tx) => tx.execute(scope));
  const got = await withPrincipalReading(
    db,
    caller,
    (tx) => tx.execute(scope),
    async (tx, found, last) => {
      expect([...found]).toEqual([...inside]);
      expect([...(await tx.execute(scope))]).toEqual([...found]);
      const answers = await last([
        event('one'),
        sql`select count(*)::int as n from audit_events where action = 'one'`,
      ]);
      expect(await events('one')).toBe(1); // another connection sees it already
      return answers[1]?.[0];
    },
  );
  expect(got).toEqual({ n: 1 });
  await isClean();
});

it('commits after fn when it gives no last statements', async () => {
  const work = async (tx: Tx) => {
    await tx.execute(event('two'));
    expect(await events('two')).toBe(0);
    return 'done';
  };
  expect(await withPrincipalReading(db, caller, nothing, work)).toBe('done');
  expect(await events('two')).toBe(1);
  await isClean();
});

const bad = sql`select 1 / 0`;
const failing: [string, () => Promise<unknown>][] = [
  ['a read that fails', () => withPrincipalReading(db, caller, (tx) => tx.execute(bad), nothing)],
  [
    'an error of fn',
    () =>
      withPrincipalReading(db, caller, nothing, async (tx) => {
        await tx.execute(event('undone'));
        throw new Error('no');
      }),
  ],
  [
    'a last statement that fails, first or not',
    () =>
      withPrincipalReading(db, caller, nothing, async (tx, _, last) => {
        await tx.execute(event('undone'));
        await last([event('undone'), bad, event('undone')]);
      }),
  ],
  [
    'a statement that failed and that fn kept to itself',
    () =>
      withPrincipalReading(db, caller, nothing, async (tx, _, last) => {
        await tx.execute(event('undone'));
        await tx.execute(bad).catch(() => {});
        return last([]);
      }),
  ],
];
it.each(failing)('%s undoes all, and leaves the connection as it was', async (_, run) => {
  await expect(run()).rejects.toThrow();
  expect(await events('undone')).toBe(0);
  await isClean();
  // Nothing holds the lock of the workspace's log either.
  await withPrincipal(db, caller, (tx) => tx.execute(event('after')));
});

it('gives the connection back: more transactions than the pool has, at the same time', async () => {
  const one = (i: number) =>
    withPrincipalReading(
      db,
      caller,
      (tx) => tx.execute<{ i: number }>(sql`select ${i}::int as i`),
      async (_, [row], last) => {
        await last([event('many')]);
        return row?.i;
      },
    );
  expect(await Promise.all([1, 2, 3, 4, 5].map(one))).toEqual([1, 2, 3, 4, 5]);
  expect(await events('many')).toBe(5);
});

// Statements that go out together: when one fails, Postgres answers each one behind it 25P02, and
// that answer can be back first. `together` throws the error of the statement that failed itself.
const codeOf = (error: { code?: string; cause?: { code?: string } }) =>
  error.cause?.code ?? error.code ?? error;
/** The same answer, a few turns later: as one that comes back through more functions. */
const later = async <T>(answer: Promise<T>): Promise<T> => {
  const got = await (async () => await (async () => await answer)())();
  return got;
};
const one = sql`select 1 as n`;
const groups: [string, (tx: Tx) => unknown[], unknown][] = [
  [
    'the first of three',
    (tx) => [later(tx.execute(bad)), tx.execute(one), tx.execute(one)],
    '22012',
  ],
  [
    'the second of three',
    (tx) => [tx.execute(one), later(tx.execute(bad)), tx.execute(one)],
    '22012',
  ],
  [
    'one that ran into its time limit',
    (tx) => [tx.execute(one), later(tx.execute(sql`select pg_sleep(5)`)), tx.execute(one)],
    '57014',
  ],
  [
    'one in a group of its own, behind a statement',
    (tx) => [tx.execute(one), together([later(tx.execute(bad)), tx.execute(one)]), tx.execute(one)],
    '22012',
  ],
  // No statement of it failed, so what its function threw is the error, whatever stands beside it.
  [
    'a function that throws',
    (tx) => [tx.execute(one), later(Promise.reject(new RangeError('no'))), tx.execute(one)],
    new RangeError('no'),
  ],
];
it.each(groups)('of statements sent together, %s is the error', async (_, group, error) => {
  // The connection's own limit: one set along with the statements holds from the next trip on.
  await db.execute(sql`set statement_timeout = 300`);
  for (const where of ['read', 'fn'] as const) {
    const run = withPrincipalReading(
      db,
      caller,
      async (tx) => (where === 'read' ? together(group(tx)) : undefined),
      async (tx) => (where === 'fn' ? together(group(tx)) : undefined),
    );
    expect([where, await run.then(() => 'nothing', codeOf)]).toEqual([where, error]);
    await isClean();
  }
  await db.execute(sql`reset statement_timeout`);
});

it('answers of statements sent together come in the order they were asked', async () => {
  const numbers = (tx: Tx) =>
    together([
      later(tx.execute<{ n: number }>(sql`select 1 as n`)),
      undefined,
      tx.execute<{ n: number }>(sql`select 2 as n`),
      false as const,
    ]);
  const [first, none, second, no] = await withPrincipalReading(
    db,
    caller,
    numbers,
    async (_, found) => found,
  );
  expect([first[0]?.n, none, second[0]?.n, no]).toEqual([1, undefined, 2, false]);
});

// As withPrincipal does it (caller-gone.test.ts): a search whose caller gave up asks nothing more.
it('starts no statement once its caller has gone, not the last ones nor the commit, and keeps nothing', async () => {
  const LEFT = { name: 'AbortError' };
  const wrote: string[] = [];
  /** Writes an event, and the caller leaves: before `fn`, between two statements, or before the last ones. */
  const leaving = (at: 'read' | 'fn' | 'last' | 'never') => {
    const leaver = new AbortController();
    const leave = (now: typeof at) => {
      if (now === at) leaver.abort();
    };
    return withPrincipalReading(
      db,
      caller,
      async (tx) => {
        await tx.execute(event(`left at ${at}`));
        leave('read');
      },
      async (tx, _found, last) => {
        await tx.execute(event(`left at ${at}`));
        wrote.push(at);
        leave('fn');
        await tx.execute(event(`left at ${at}`));
        leave('last');
        await last([event(`left at ${at}`)]);
      },
      leaver.signal,
    );
  };
  for (const at of ['read', 'fn', 'last'] as const) {
    await expect(leaving(at)).rejects.toMatchObject(LEFT);
    expect(await events(`left at ${at}`)).toBe(0);
    await isClean();
  }
  expect(wrote).toEqual(['fn', 'last']);
  // One who stays gets all of it, and one who left before it began costs the connection nothing.
  await leaving('never');
  expect(await events('left at never')).toBe(4);
  const early = withPrincipalReading(
    db,
    caller,
    (tx) => tx.execute(event('early')),
    nothing,
    AbortSignal.abort(),
  );
  await expect(early).rejects.toMatchObject(LEFT);
  expect(await events('early')).toBe(0);
  await isClean();
});
