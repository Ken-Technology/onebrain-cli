import { log } from '@onebrain/core';
import type postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

/**
 * Every postgres() client of this file has its unsafe() wrapped: while `spy.sent` is a list, each
 * statement goes into it, and a statement in `spy.refused` fails with its SQLSTATE instead of
 * reaching the server, as a server that refuses it would answer.
 */
const spy = vi.hoisted(() => ({
  sent: null as string[] | null,
  refused: new Map<string, string>(),
}));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof postgres }>();
  const connect = (...args: unknown[]) => {
    const client = (actual.default as (...a: unknown[]) => postgres.Sql)(...args);
    const unsafe = client.unsafe as (...a: unknown[]) => unknown;
    client.unsafe = ((statement: string, ...rest: unknown[]) => {
      spy.sent?.push(statement);
      const code = spy.refused.get(statement);
      if (code !== undefined) {
        return Promise.reject(Object.assign(new Error(`refused: ${statement}`), { code }));
      }
      return unsafe(statement, ...rest);
    }) as postgres.Sql['unsafe'];
    return client;
  };
  return { ...actual, default: Object.assign(connect, actual.default) };
});

/**
 * The SQL statements of one unsafe() call, each with its whitespace folded and its passwords left
 * out. A call with a dollar-quoted body is one statement; any other splits at its semicolons.
 */
const statementsOf = (call: string): string[] =>
  (call.includes('$') ? [call] : call.split(';'))
    .map((statement) =>
      statement
        .replace(/\s+/g, ' ')
        .replace(/password '(?:[^']|'')*'/g, "password '***'")
        .trim(),
    )
    .filter((statement) => statement !== '');

const role = (name: string, attributes: string) =>
  `do $onebrain$ begin begin create role ${name} ${attributes}; exception when duplicate_object or unique_violation then null; end; begin alter role ${name} ${attributes}; exception when internal_error then null; end; end $onebrain$;`;
const roleSetting = (name: string, setting: string) =>
  `do $onebrain$ begin alter role ${name} set ${setting}; exception when internal_error or unique_violation then null; end $onebrain$;`;

/**
 * What main's migrate step (before DEV-20381) sends as the admin itself, in order, up to the
 * `set role onebrain_owner` after which the session is the owner role's whoever the admin is. Where
 * the admin is a superuser this is what it runs. Two differences: a role's
 * setting tolerates unique_violation too (DEV-27250), and the run's lock is asked for in tries
 * that end at once, each with the session it is asked in, where one statement waited for it
 * (takeRunLock, DEV-38286).
 */
const MAIN = [
  "set statement_timeout = '20min'",
  "set idle_in_transaction_session_timeout = '5min'",
  'set pg_stat_statements.track_utility = off',
  'select pg_try_advisory_lock(7412093311) as held, pg_backend_pid() as pid',
  role('onebrain_owner', 'nologin bypassrls'),
  role('onebrain_app', "login nobypassrls password '***'"),
  roleSetting('onebrain_app', "statement_timeout = '60s'"),
  roleSetting('onebrain_app', "idle_in_transaction_session_timeout = '60s'"),
  roleSetting('onebrain_app', 'jit = off'),
  role('onebrain_worker', "login nobypassrls password '***'"),
  role('onebrain_loop', "login nobypassrls password '***'"),
  roleSetting('onebrain_worker', "statement_timeout = '10min'"),
  roleSetting('onebrain_worker', "idle_in_transaction_session_timeout = '5min'"),
  roleSetting('onebrain_loop', "statement_timeout = '2min'"),
  roleSetting('onebrain_loop', "idle_in_transaction_session_timeout = '5min'"),
  'create extension if not exists vector',
  'create extension if not exists pg_stat_statements',
  "do $$ begin execute format('grant create on database %I to onebrain_owner', current_database()); execute format('revoke temporary on database %I from public', current_database()); end $$",
  'grant usage, create on schema public to onebrain_owner',
  'grant usage on schema public to onebrain_loop',
  'set role onebrain_owner',
];

/** The reads DEV-20381 added: the admin's facts, and the settings that keep the passwords out. */
const NEW_READ = /^select current_(user|setting)\b/;

/** What an admin that is not a superuser sends besides, right before `set role onebrain_owner`. */
const OWNER_FOR_ADMIN =
  'do $onebrain$ begin grant onebrain_owner to current_user with inherit true, set true; exception when internal_error or unique_violation then null; end $onebrain$;';

describe('what the migrate step sends', () => {
  let database: TestDatabase;
  // CI's job "Postgres without a superuser" says so; every other run has a superuser.
  const noSuperuser = process.env.ONEBRAIN_EXPECT_NO_SUPERUSER === '1';

  /** The statements of a run of `step`, in order. */
  async function sentBy(step: () => Promise<unknown>): Promise<string[]> {
    spy.sent = [];
    try {
      await step();
      return spy.sent.flatMap(statementsOf);
    } finally {
      spy.sent = null;
    }
  }

  beforeAll(async () => {
    database = await createTestDatabase();
  });

  afterEach(() => {
    spy.sent = null;
    spy.refused.clear();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await database?.drop();
  });

  it("sends main's statements and two reads as the admin, so a superuser runs what it ran", async () => {
    const sent = await sentBy(() => runMigrations(database.url));
    const end = sent.indexOf('set role onebrain_owner');
    expect(end).toBeGreaterThan(0);
    const asAdmin = sent.slice(0, end + 1);
    expect(asAdmin.filter((statement) => NEW_READ.test(statement))).toHaveLength(2);
    expect(asAdmin.filter((statement) => !NEW_READ.test(statement))).toEqual(
      noSuperuser ? [...MAIN.slice(0, -1), OWNER_FOR_ADMIN, 'set role onebrain_owner'] : MAIN,
    );
    // From there on the session stays the owner role.
    expect(
      sent
        .slice(end + 1)
        .filter((statement) => /\b(set|reset) role\b|session authorization/i.test(statement)),
    ).toEqual([]);
  });

  it('goes on without pg_stat_statements where the server refuses it with 0A000, and stops where it refuses vector so', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    spy.refused.set('create extension if not exists pg_stat_statements', '0A000');
    await runMigrations(database.url);
    expect(warned).toHaveBeenCalledWith(
      'The migrate step skipped a statement the server does not let its admin run',
      expect.objectContaining({ statement: 'create extension if not exists pg_stat_statements' }),
    );

    spy.refused.clear();
    spy.refused.set('create extension if not exists vector', '0A000');
    await expect(runMigrations(database.url)).rejects.toMatchObject({ code: '0A000' });
  });

  it("stops before the advisory lock and any role statement where Azure's Query Store records utility statements", async () => {
    // Startup parameters: a server without Query Store keeps them as placeholders the session
    // reads back, as an Azure server answers with Query Store on.
    const url = new URL(database.url);
    url.searchParams.set('pg_qs.query_capture_mode', 'top');
    url.searchParams.set('pg_qs.track_utility', 'on');
    let failure: unknown;
    const sent = await sentBy(() =>
      runMigrations(url.href).catch((error: unknown) => {
        failure = error;
      }),
    );
    expect(String(failure)).toContain('Set the server parameter pg_qs.track_utility to off');
    expect(sent.filter((statement) => !/^(set|select current_)/.test(statement))).toEqual([]);
  });
});
