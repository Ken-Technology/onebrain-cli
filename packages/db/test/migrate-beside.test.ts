// DEV-37310: the indexes find reads the newest sessions from are built by the migrate step itself,
// beside reads and writes and after everything else (BESIDE_INDEXES and buildBeside in
// src/migrate.ts), where sql/424-agent-find.sql built them in its transaction, which
// onebrain_deploy.index refuses above 100,000 rows. And the column they are in the order of (DEV-38286): the
// 11 minutes a session was last seen in (agent_sessions.seen_slot), written with every seen_at and
// filled once for the rows from before it. What find reads with them is in
// apps/api/test/agent-messages-find.test.ts.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '@onebrain/core';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Caller, type Db, runMigrations } from '../src/index.ts';
import * as migrate from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const NAMES = migrate.BESIDE_INDEXES.map((index) => index.name);
const NEWEST = 'agent_sessions_newest_idx';
const REPO_NEWEST = 'agent_sessions_repo_newest_idx';
const BUILT = 'Built an index beside reads and writes';
const NOT_BUILT = 'An index could not be built now; the next deploy builds it';
const LEFT = 'What a replaced index left could not be dropped now; the next deploy drops it';
const sqlSource = fileURLToPath(new URL('../sql', import.meta.url));

let database: TestDatabase;
let admin: Db;
const holders: postgres.Sql[] = [];

beforeEach(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(holders.splice(0).map((holder) => holder.end({ timeout: 0 })));
  await database?.drop();
});

type Index = { def: string; valid: boolean; owner: string; by: string | null };
/** The four: definition, whether it is valid, whose it is, and what the step wrote on it. */
async function indexes(): Promise<Record<string, Index>> {
  const rows = await admin.$client<({ name: string } & Index)[]>`
    select c.relname as name, pg_get_indexdef(i.indexrelid) as def, i.indisvalid as valid,
           pg_get_userbyid(c.relowner) as owner, obj_description(c.oid, 'pg_class') as by
      from pg_index i join pg_class c on c.oid = i.indexrelid
     where c.relnamespace = 'public'::regnamespace and c.relname = any(${NAMES})`;
  return Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest]));
}

/** A transaction that ran `statement` and stays open until the function it answers is called. */
async function holding(statement: string): Promise<() => Promise<void>> {
  const holder = postgres(database.url, { max: 1, onnotice: () => {} });
  holders.push(holder);
  let release = () => {};
  let held: Promise<unknown> = Promise.resolve();
  await new Promise<void>((ran, failed) => {
    held = holder
      .begin(async (sql) => {
        await sql.unsafe(statement);
        ran();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      })
      .catch(failed);
  });
  return async () => {
    release();
    await held;
  };
}

/** How often the step said that it built `name`, and whether in place of one that was there. */
const built = (said: { mock: { calls: unknown[][] } }, name: string) =>
  said.mock.calls
    .filter(([line, more]) => line === BUILT && (more as { index: string }).index === name)
    .map(([, more]) => (more as { replaced: boolean }).replaced);

describe('the indexes find reads the newest sessions from', () => {
  it('are there after a migrate, each valid, the owner role its own, and no file of sql/ builds one', async () => {
    const all = await indexes();
    expect(Object.keys(all).sort()).toEqual([...NAMES].sort());
    for (const [name, index] of Object.entries(all)) {
      expect(index, name).toMatchObject({ valid: true, owner: 'onebrain_owner' });
      expect(index.by, name).toMatch(/^Built by migrate: [0-9a-f]{16}$/);
    }
    // The three of the newest have the slot a session was last seen in before the order
    // (DEV-38286), and are else what sql/424-agent-find.sql built until then; the fourth to the word.
    expect(all[NEWEST]?.def).toBe(
      "CREATE INDEX agent_sessions_newest_idx ON public.agent_sessions USING btree (workspace_id, state, seen_slot, started_at DESC, id, seen_at) WHERE ((id = root_id) AND (state <> 'ended'::text) AND (NOT private) AND (NOT limited))",
    );
    expect(all[REPO_NEWEST]?.def).toBe(
      "CREATE INDEX agent_sessions_repo_newest_idx ON public.agent_sessions USING btree (workspace_id, repo, state, seen_slot, started_at DESC, id, seen_at) WHERE ((id = root_id) AND (state <> 'ended'::text) AND (NOT private) AND (NOT limited))",
    );
    expect(all.agent_sessions_person_newest_idx?.def).toBe(
      "CREATE INDEX agent_sessions_person_newest_idx ON public.agent_sessions USING btree (workspace_id, person_id, state, seen_slot, started_at DESC, id, seen_at, repo) WHERE ((id = root_id) AND (state <> 'ended'::text))",
    );
    expect(all.agent_sessions_below_idx?.def).toBe(
      "CREATE INDEX agent_sessions_below_idx ON public.agent_sessions USING btree (workspace_id, person_id, root_id) WHERE ((state = 'working'::text) AND (id <> root_id))",
    );
    // Each statement is written as Postgres writes the index, so the step knows one that is as
    // its statement makes it from one that is not (definitionOf).
    for (const { name, statement } of migrate.BESIDE_INDEXES) {
      expect(all[name]?.def, name).toBe(migrate.definitionOf(statement));
    }
    // And no file of sql/ names one in a statement: there a build holds up every write.
    for (const file of readdirSync(sqlSource).filter((name) => name.endsWith('.sql'))) {
      const statements = readFileSync(join(sqlSource, file), 'utf8').replace(/^\s*--.*$/gm, '');
      for (const name of NAMES) expect(statements, `${file}, ${name}`).not.toContain(name);
    }
  });

  it('builds one that is missing, and nothing at the next run', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const before = await indexes();
    await runMigrations(database.url);
    expect(NAMES.flatMap((name) => built(said, name))).toEqual([]);

    await admin.$client.unsafe(`drop index ${NEWEST}`);
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
    expect(built(said, NEWEST)).toEqual([false]);

    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
    expect(NAMES.flatMap((name) => built(said, name))).toEqual([false]);
  });

  // An earlier head of the pull request built two of the names without the state and with the
  // private sessions, in sql/: `create index if not exists` passed them for good.
  it('replaces one of its name that was built another way, by an earlier version or by hand', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}, ${REPO_NEWEST}`);
    await admin.$client.unsafe(`
      create index ${NEWEST} on agent_sessions (workspace_id, started_at desc, id, seen_at)
        where id = root_id and state <> 'ended'`);
    await admin.$client.unsafe(`
      create index ${REPO_NEWEST} on agent_sessions (workspace_id, repo, started_at desc, id, seen_at)
        where id = root_id and state <> 'ended'`);
    expect((await indexes())[NEWEST]?.def).not.toBe(before[NEWEST]?.def);

    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
    expect(built(said, NEWEST)).toEqual([true]);
    expect(built(said, REPO_NEWEST)).toEqual([true]);
    expect(NAMES.flatMap((name) => built(said, name))).toHaveLength(2);
  });

  it('drops what a build that was cut off left, and builds it', async () => {
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}`);
    const statement = migrate.BESIDE_INDEXES.find(({ name }) => name === NEWEST)?.statement;
    // A write that is under way: a concurrent build waits for its transaction.
    const release = await holding('lock table agent_sessions in row exclusive mode');
    const builder = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(builder);
    await builder.unsafe('set statement_timeout = 500');
    await expect(builder.unsafe(statement as string)).rejects.toMatchObject({ code: '57014' });
    await release();
    expect((await indexes())[NEWEST]).toMatchObject({ valid: false });

    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
  });

  it('holds up no write and no deploy while a transaction that wrote the table is open, and builds it at the next', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}`);
    const release = await holding('lock table agent_sessions in row exclusive mode');
    const deploy = runMigrations(database.url, { ...migrate.LOCK_SCHEDULE, buildMs: 3_000 });
    // It waits for that transaction, with the index there and not yet valid.
    await vi.waitFor(async () => expect((await indexes())[NEWEST]?.valid).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });
    const other = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(other);
    await other.begin(async (sql) => {
      await sql`set local lock_timeout = 1`;
      await sql`select count(*) from agent_sessions`;
      await sql`update agent_sessions set seen_at = now()`;
      await sql`delete from agent_sessions`;
    });
    await deploy;
    expect(warned).toHaveBeenCalledWith(
      NOT_BUILT,
      expect.objectContaining({ index: NEWEST, code: '57014', withinMs: 3_000 }),
    );
    // The others were there, so nothing else was tried; this one is left for the next run.
    expect(warned.mock.calls.filter(([line]) => line === NOT_BUILT)).toHaveLength(1);
    expect((await indexes())[NEWEST]).toMatchObject({ valid: false });

    await release();
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
  }, 120_000);

  it('goes on to the next when one cannot be built at all, and leaves the session its 20 minutes', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const client = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(client);
    await client.unsafe("set statement_timeout = '20min'; set role onebrain_owner");
    await migrate.buildBeside(
      client,
      [
        { name: 'none_idx', statement: 'create index concurrently none_idx on no_such_table (id)' },
        {
          name: 'agent_sessions_test_idx',
          statement:
            'create index concurrently agent_sessions_test_idx on agent_sessions (harness)',
        },
      ],
      10_000,
    );
    expect(warned).toHaveBeenCalledWith(
      NOT_BUILT,
      expect.objectContaining({ index: 'none_idx', code: '42P01' }),
    );
    const [made] = await client<{ valid: boolean; owner: string }[]>`
      select i.indisvalid as valid, pg_get_userbyid(c.relowner) as owner
        from pg_index i join pg_class c on c.oid = i.indexrelid
       where c.relname = 'agent_sessions_test_idx'`;
    expect(made).toEqual({ valid: true, owner: 'onebrain_owner' });
    const [limit] = await client`show statement_timeout`;
    expect(limit?.statement_timeout).toBe('20min');

    // With no time left it runs no statement at all: nothing is dropped, nothing half built.
    const before = await indexes();
    await client.unsafe(`comment on index public.${NEWEST} is 'by hand'`);
    await migrate.buildBeside(client, migrate.BESIDE_INDEXES, 0);
    expect(warned).toHaveBeenLastCalledWith(
      NOT_BUILT,
      expect.objectContaining({ index: NEWEST, withinMs: 0 }),
    );
    expect(await indexes()).toEqual({ ...before, [NEWEST]: { ...before[NEWEST], by: 'by hand' } });
  });
});

// DEV-38286, the review of that step: four cases in which it left a deploy failed, an index gone
// or the run without its lock.
describe('the step that builds them, where it is not alone or not as it was left', () => {
  /** Every index of the table that the step made or could have left, by name: its id and whether it is valid. */
  const made = async () => {
    const rows = await admin.$client<{ name: string; id: number; valid: boolean }[]>`
      select c.relname as name, c.oid::int as id, i.indisvalid as valid
        from pg_index i join pg_class c on c.oid = i.indexrelid
       where c.relnamespace = 'public'::regnamespace
         and c.relname ~ ${`^(${NAMES.join('|')})(_new|_old)?$`}`;
    return Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest]));
  };
  /** What the step said of each index it could not build: its name and the code. */
  const notBuilt = (warned: { mock: { calls: unknown[][] } }) =>
    warned.mock.calls
      .filter(([line]) => line === NOT_BUILT)
      .map(([, more]) => more as { index: string; code: unknown })
      .map(({ index, code }) => [index, code]);

  // A second run waited for the first one's lock inside one statement, and the first one's build
  // waited for that statement's snapshot: Postgres ended one of the two as a deadlock (40P01), five
  // times of five.
  it('lets two runs at the same moment take turns, and builds each index once', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NAMES.join(', ')}`);
    await expect(
      Promise.all([runMigrations(database.url), runMigrations(database.url)]),
    ).resolves.toEqual([undefined, undefined]);
    expect(await indexes()).toEqual(before);
    expect(NAMES.map((name) => built(said, name))).toEqual(NAMES.map(() => [false]));
  }, 120_000);

  // Between two tries for the lock no statement is open that would fail, and the client goes on
  // in a new session: without the settings of the run, it took the lock and ran the whole step.
  it('fails when the server ends the session of a run that waits for another one', async () => {
    // Another run holds the database: the lock of runMigrations (MIGRATE_LOCK).
    const other = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(other);
    await other.unsafe('select pg_advisory_lock(7412093311)');
    const waited = runMigrations(database.url).then(
      () => 'passed',
      (error: Error) => error.message,
    );
    // The session that asks for the lock in tries, idle between two of them.
    const asking = async () => {
      const [session] = await admin.$client<{ pid: number }[]>`
        select pid from pg_stat_activity
         where datname = current_database() and pid <> pg_backend_pid()
           and query like 'select pg_try_advisory_lock(%'`;
      return session?.pid;
    };
    await vi.waitFor(async () => expect(await asking()).toBeDefined(), {
      timeout: 30_000,
      interval: 50,
    });
    await admin.$client`select pg_terminate_backend(${(await asking()) as number}::int)`;
    // The lock is free: a session that came back in its place would take it and go on.
    await other.unsafe('select pg_advisory_unlock(7412093311)');
    // Its own word for it, or the server's where the end came in the middle of a try.
    expect(await waited).toMatch(/ended while it waited for another one|terminating connection/);
  }, 120_000);

  // One built by hand with the same statement, or by a version whose statement read another way,
  // was dropped and built again: a deploy without that index for nothing.
  it('keeps one that is as its statement makes it, whatever is written on it, and writes its comment', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const before = await indexes();
    const ids = await made();
    await admin.$client.unsafe(`comment on index public.${NEWEST} is null`);
    await admin.$client.unsafe(
      `comment on index public.${REPO_NEWEST} is 'Built by migrate: 0000000000000000'`,
    );
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
    expect(await made()).toEqual(ids);
    expect(NAMES.flatMap((name) => built(said, name))).toEqual([]);
  });

  // The old one was dropped first, beside reads and writes too, and that drop was cut off half way:
  // the index went from valid to not valid, and find read without it until the next deploy.
  it('builds beside one of another definition, which stays as it is until the new one is there', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}`);
    await admin.$client.unsafe(`
      create index ${NEWEST} on agent_sessions (workspace_id, started_at desc, id, seen_at)
        where id = root_id and state <> 'ended'`);
    const old = await indexes();
    const oldId = (await made())[NEWEST]?.id;
    // A transaction that began before and is still open, as a dump holds one: a build beside
    // writes, and a drop beside them, waits for it.
    const release = await holding(
      'set transaction isolation level repeatable read; select count(*) from agent_sessions',
    );
    await runMigrations(database.url, { ...migrate.LOCK_SCHEDULE, buildMs: 2_000 });
    expect(notBuilt(warned)).toEqual([[NEWEST, '57014']]);
    expect((await indexes())[NEWEST]).toEqual(old[NEWEST]);
    expect((await made())[NEWEST]).toEqual({ id: oldId, valid: true });

    await release();
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
    expect(Object.keys(await made()).sort()).toEqual([...NAMES].sort());
    expect(built(said, NEWEST)).toEqual([true]);
  }, 120_000);

  // What a request does meanwhile: its transaction has read the table and is still open. Of a
  // replacement only the drop of the old index waits for it, and the next run makes up for that.
  it('replaces one while a transaction that read the table is open, and drops the old one at the next run', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}`);
    await admin.$client.unsafe(`
      create index ${NEWEST} on agent_sessions (workspace_id, started_at desc, id, seen_at)
        where id = root_id and state <> 'ended'`);
    const oldId = (await made())[NEWEST]?.id;
    const release = await holding('select count(*) from agent_sessions');
    await runMigrations(database.url, { ...migrate.LOCK_SCHEDULE, buildMs: 2_000 });
    // The new one has the name, and find reads it. The old one is still there, under its other name.
    expect(await indexes()).toEqual(before);
    expect(built(said, NEWEST)).toEqual([true]);
    expect(notBuilt(warned)).toEqual([]);
    expect(warned).toHaveBeenCalledWith(
      LEFT,
      expect.objectContaining({ index: NEWEST, code: '57014' }),
    );
    expect((await made())[`${NEWEST}_old`]).toMatchObject({ id: oldId });

    await release();
    await runMigrations(database.url);
    expect(Object.keys(await made()).sort()).toEqual([...NAMES].sort());
    expect(await indexes()).toEqual(before);
  }, 120_000);

  it('drops what a replacement that was cut off left behind, and nothing else', async () => {
    const before = await indexes();
    const ids = await made();
    await admin.$client.unsafe(
      `create index ${NEWEST}_new on agent_sessions (workspace_id, started_at)`,
    );
    await admin.$client.unsafe(`create index ${NEWEST}_old on agent_sessions (workspace_id, id)`);
    await runMigrations(database.url);
    expect(await made()).toEqual(ids);
    expect(await indexes()).toEqual(before);
  });

  // The step took it for a build that failed and went on, on the connection postgres.js opens for
  // the next statement: as the admin login, without the owner role and without the run's lock.
  it('fails when the server ends its session in the middle of a build, and tries no other index', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NEWEST}, ${REPO_NEWEST}`);
    const release = await holding('lock table agent_sessions in row exclusive mode');
    const deploy = runMigrations(database.url, { ...migrate.LOCK_SCHEDULE, buildMs: 60_000 });
    const ended = deploy.then(
      () => 'passed',
      (error: { code?: string }) => error.code,
    );
    const building = async () => {
      const [session] = await admin.$client<{ pid: number }[]>`
        select pid from pg_stat_activity
         where datname = current_database() and pid <> pg_backend_pid()
           and state = 'active' and query ilike 'create index concurrently%'`;
      return session?.pid;
    };
    await vi.waitFor(async () => expect(await building()).toBeDefined(), {
      timeout: 30_000,
      interval: 50,
    });
    await admin.$client`select pg_terminate_backend(${(await building()) as number}::int)`;
    // 57P01: "terminating connection due to administrator command".
    expect(await ended).toBe('57P01');
    expect(notBuilt(warned)).toEqual([]);
    expect((await indexes())[REPO_NEWEST]).toBeUndefined();

    await release();
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
  }, 120_000);

  // The first index waited for the long transaction until the time of all four was over, and the
  // other three were not tried: had it ended meanwhile, they would not have been built either.
  it('gives each index its own share of the time, and says of each that it was not built', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const before = await indexes();
    await admin.$client.unsafe(`drop index ${NAMES.join(', ')}`);
    const release = await holding(
      'set transaction isolation level repeatable read; select count(*) from agent_sessions',
    );
    await runMigrations(database.url, { ...migrate.LOCK_SCHEDULE, buildMs: 8_000 });
    // Each was tried and ran into the statement's own limit: its build is there, not yet valid.
    expect(notBuilt(warned)).toEqual(NAMES.map((name) => [name, '57014']));
    expect(await made()).toEqual(
      Object.fromEntries(NAMES.map((name) => [name, { id: expect.any(Number), valid: false }])),
    );

    await release();
    await runMigrations(database.url);
    expect(await indexes()).toEqual(before);
  }, 120_000);

  // With the time of the first not used up, the next has more: a build that takes a moment leaves
  // the rest of its share to the others.
  it('leaves the time one index did not need to those after it', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const client = postgres(database.url, { max: 1, onnotice: () => {} });
    holders.push(client);
    await client.unsafe("set statement_timeout = '20min'; set role onebrain_owner");
    const sent = vi.spyOn(client, 'unsafe');
    const test = (name: string) => ({
      name,
      statement: `create index concurrently ${name} on agent_sessions (harness)`,
    });
    await migrate.buildBeside(client, [test('one_test_idx'), test('two_test_idx')], 60_000);
    expect(notBuilt(warned)).toEqual([]);
    // The limit of each statement, in milliseconds: half of the minute for the first index, and
    // all that is left of the minute for the second.
    const limits = sent.mock.calls.flatMap(([statement]) => {
      const limit = /^set statement_timeout = (\d+)$/.exec(statement)?.[1];
      return limit ? [Number(limit)] : [];
    });
    expect(limits[0]).toBeLessThanOrEqual(30_000);
    expect(limits[0]).toBeGreaterThan(20_000);
    expect(limits.at(-1)).toBeGreaterThan(30_000);
  });

  it('knows a session that is gone from a statement that failed', () => {
    // The server ended it or went down, the connection broke, postgres.js or the socket says so.
    for (const code of ['57P01', '57P02', '57P03', '57P05', '08006', '08003', '08P01']) {
      expect(migrate.lostSession({ code }), code).toBe(true);
    }
    for (const code of ['CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECTION_ENDED']) {
      expect(migrate.lostSession({ code }), code).toBe(true);
    }
    for (const code of ['CONNECT_TIMEOUT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN']) {
      expect(migrate.lostSession({ code }), code).toBe(true);
    }
    expect(migrate.lostSession({ cause: { code: '57P01' } })).toBe(true);
    // A statement that ran out of time or was cancelled, a lost deadlock, a lock that did not
    // come, a full disk, a table that is not there: the session is as it was.
    for (const code of ['57014', '40P01', '55P03', '53100', '42P01', '42501', 'XX000']) {
      expect(migrate.lostSession({ code }), code).toBe(false);
    }
    for (const none of [new Error('The time ran out'), null, undefined, 'CONNECTION_CLOSED']) {
      expect(migrate.lostSession(none)).toBe(false);
    }
  });
});

describe('the 11 minutes a session was last seen in', () => {
  const LOCKS = { timeoutMs: 200, attempts: 2, retryWaitMs: 20, maxRetryWaitMs: 20 };
  let alice: Caller;
  /** A session seen at `seen`, an SQL time: its id. */
  const session = async (seen: string) => {
    const id = randomUUID();
    await admin.$client.unsafe(
      `insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                   harness, client_session, seen_at)
       values ($1::uuid, $2, $3, $4::uuid, $4::uuid, $1::uuid, 'claude-code', $1::text, ${seen})`,
      [id, alice.workspaceId, `s${id.slice(0, 8)}`, alice.principalId],
    );
    return id;
  };
  const slots = async (ids: string[]) => {
    const rows = await admin.$client<{ id: string; slot: number | null; right: number }[]>`
      select id, seen_slot as slot, floor(extract(epoch from seen_at) / 660)::int as right
        from agent_sessions where id = any(${ids})`;
    return ids.map((id) => rows.find((row) => row.id === id));
  };
  beforeEach(async () => {
    alice = await seed(admin, 'a');
  });

  it('is written with every seen_at, whoever writes it, and by nothing else', async () => {
    const ids = [
      await session('now()'),
      await session("now() - interval '2 days'"),
      // The last moment of a slot and the first of the next.
      await session('to_timestamp(660 * 2700000 - 0.000001)'),
      await session('to_timestamp(660 * 2700000)'),
    ];
    const first = await slots(ids);
    for (const row of first) expect(row?.slot).toBe(row?.right);
    expect([first[2]?.slot, first[3]?.slot]).toEqual([2_699_999, 2_700_000]);

    // A line that says its session is there, as the API does: with its own columns alone.
    await admin.$client`update agent_sessions set seen_at = now() where id = ${ids[1] as string}`;
    await admin.$client`update agent_sessions set state = 'idle' where id = ${ids[2] as string}`;
    const then = await slots(ids);
    expect(then[1]?.slot).toBe(then[0]?.slot);
    expect(then[1]?.slot).toBe(then[1]?.right);
    expect(then[2]?.slot).toBe(2_699_999);
    // What a writer gives a new row itself is written over.
    const given = randomUUID();
    await admin.$client.unsafe(
      `insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                   harness, client_session, seen_slot)
       values ($1::uuid, $2, 'given', $3::uuid, $3::uuid, $1::uuid, 'claude-code', $1::text, 7)`,
      [given, alice.workspaceId, alice.principalId],
    );
    const [own] = await slots([given]);
    expect(own?.slot).toBe(own?.right);
    // The API updates seen_at, and may not write the slot itself.
    const [may] = await admin.$client`
      select has_column_privilege('onebrain_app', 'agent_sessions', 'seen_at', 'update') as seen,
             has_column_privilege('onebrain_app', 'agent_sessions', 'seen_slot', 'update') as slot`;
    expect(may).toEqual({ seen: true, slot: false });
  });

  it('is filled once for the rows of the last hour from before the column, and no other row is written', async () => {
    const ids = [
      await session('now()'),
      await session("now() - interval '50 minutes'"),
      await session("now() - interval '2 hours'"),
      await session('now()'),
    ];
    // As a database from before the column has them: no slot, and nothing says the fill ran.
    await admin.$client`update agent_sessions set seen_slot = null where id = any(${ids.slice(0, 3)})`;
    await admin.$client`delete from onebrain_deploy.fills where name = ${migrate.SEEN_SLOT.name}`;
    const versions = async () =>
      (
        await admin.$client`select id, xmin::text from agent_sessions where id = any(${ids}) order by id`
      ).map(({ id, xmin }) => `${id} ${xmin}`);
    const before = await versions();

    await runMigrations(database.url);
    const filled = await slots(ids);
    expect(filled.map((row) => row?.slot)).toEqual([
      filled[0]?.right,
      filled[1]?.right,
      null,
      filled[3]?.right,
    ]);
    const after = await versions();
    expect(after.filter((row) => !before.includes(row))).toHaveLength(2);

    // Once: a row that comes without a slot later is not looked for again.
    await admin.$client`update agent_sessions set seen_slot = null where id = ${ids[0] as string}`;
    await runMigrations(database.url);
    expect((await slots(ids))[0]?.slot).toBeNull();
  });

  it('walks the sessions a page at a time', async () => {
    const ids = (await Promise.all(Array.from({ length: 5 }, () => session('now()')))).sort();
    await admin.$client`update agent_sessions set seen_slot = null`;
    await admin.$client`delete from onebrain_deploy.fills where name = ${migrate.SEEN_SLOT.name}`;
    const client = database.connect('admin').$client;
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    await migrate.fillOnce(client, LOCKS, { ...migrate.SEEN_SLOT, rows: 2 });
    for (const row of await slots(ids)) expect(row?.slot).toBe(row?.right);
    expect(said).toHaveBeenCalledWith('Filled the rows from before a column', {
      fill: 'agent_sessions.seen_slot',
      filled: 5,
      pages: 3,
    });
  });
});
