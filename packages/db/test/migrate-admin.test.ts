import { randomBytes } from 'node:crypto';
import { log } from '@onebrain/core';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  keepPasswordsOutOfStats,
  MIN_PGVECTOR,
  ranIfAllowed,
  runMigrations,
  type ServerFacts,
  serverProblems,
} from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase, testServerUrl } from '../src/testing.ts';

/** An admin as Azure Database for PostgreSQL makes one, given BYPASSRLS, on Postgres 17 with pgvector 0.8.7. */
const facts = (over: Partial<ServerFacts> = {}): ServerFacts => ({
  admin: 'azure_admin',
  database: 'onebrain',
  superuser: false,
  bypassrls: true,
  createrole: true,
  ownsDatabase: true,
  serverVersion: 170006,
  vectorInstalled: null,
  vectorAvailable: '0.8.7',
  ...over,
});

describe('serverProblems', () => {
  it('passes an admin with BYPASSRLS, CREATEROLE and the database, on Postgres 16 or newer with pgvector 0.8', () => {
    expect(serverProblems(facts())).toEqual([]);
    expect(serverProblems(facts({ serverVersion: 160004 }))).toEqual([]);
    expect(serverProblems(facts({ vectorInstalled: '0.8.0' }))).toEqual([]);
    // Compared part by part as numbers: 0.10 is newer than 0.8.
    expect(serverProblems(facts({ vectorAvailable: '0.10.1' }))).toEqual([]);
  });

  it('names BYPASSRLS when the admin lacks it (acceptance step 12)', () => {
    const problems = serverProblems(facts({ bypassrls: false }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('The admin role "azure_admin" lacks BYPASSRLS');
    expect(problems[0]).toContain("One Brain's own Postgres container");
  });

  it('names every other thing an admin that is not a superuser needs, all at once', () => {
    const problems = serverProblems(
      facts({ createrole: false, ownsDatabase: false, serverVersion: 150008 }),
    );
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).toContain('Postgres 15 needs a superuser');
    expect(problems.join('\n')).toContain('"azure_admin" lacks CREATEROLE');
    expect(problems.join('\n')).toContain('does not own database "onebrain"');
  });

  it(`stops on a server without pgvector ${MIN_PGVECTOR} or newer, superuser or not`, () => {
    expect(MIN_PGVECTOR).toBe('0.8.0');
    expect(serverProblems(facts({ vectorAvailable: null }))).toEqual([
      expect.stringContaining('The server has no pgvector extension'),
    ]);
    expect(serverProblems(facts({ superuser: true, vectorInstalled: '0.7.4' }))).toEqual([
      expect.stringContaining('Database "onebrain" has pgvector 0.7.4'),
    ]);
    expect(serverProblems(facts({ vectorAvailable: '0.7.4' }))).toEqual([
      expect.stringContaining('The server offers pgvector 0.7.4'),
    ]);
  });

  it('asks a superuser for nothing but pgvector: its server migrates as it did', () => {
    const superuser = facts({
      superuser: true,
      bypassrls: false,
      createrole: false,
      ownsDatabase: false,
      serverVersion: 150008,
    });
    expect(serverProblems(superuser)).toEqual([]);
  });
});

/**
 * The admin connection, one statement at a time: a statement in `refused` fails as a server refuses
 * a superuser's statement (42501); any other answers `rows`.
 */
function fakeClient(refused: string[], rows: unknown[] = []) {
  const ran: string[] = [];
  const unsafe = async (statement: string) => {
    ran.push(statement);
    if (refused.includes(statement)) {
      throw Object.assign(new Error(`permission denied: ${statement}`), { code: '42501' });
    }
    return rows;
  };
  return { client: { unsafe } as unknown as postgres.Sql, ran };
}

describe('ranIfAllowed', () => {
  const CREATE = 'create extension if not exists pg_stat_statements';

  it('runs the statement and answers true', async () => {
    const { client, ran } = fakeClient([]);
    expect(await ranIfAllowed(client, CREATE)).toBe(true);
    expect(ran).toEqual([CREATE]);
  });

  it('answers false when the server refuses it for lack of privilege, and throws any other error', async () => {
    const { client } = fakeClient([CREATE]);
    expect(await ranIfAllowed(client, CREATE)).toBe(false);
    const broken = {
      unsafe: async () => {
        throw Object.assign(new Error('no such table'), { code: '42P01' });
      },
    } as unknown as postgres.Sql;
    await expect(ranIfAllowed(broken, 'select 1')).rejects.toThrow('no such table');
  });

  it('answers false for another SQLSTATE only where the caller names it', async () => {
    const unsupported = {
      unsafe: async () => {
        throw Object.assign(new Error('not allowlisted'), { code: '0A000' });
      },
    } as unknown as postgres.Sql;
    expect(await ranIfAllowed(unsupported, CREATE, ['42501', '0A000'])).toBe(false);
    await expect(ranIfAllowed(unsupported, CREATE)).rejects.toThrow('not allowlisted');
  });
});

describe('keepPasswordsOutOfStats', () => {
  const SET = 'set pg_stat_statements.track_utility = off';
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The one read after it: the server's settings, each null where the server has no such parameter.
  const READ = expect.stringMatching(
    /^\s*select current_setting\('pg_stat_statements\.track_utility', true\)[^;]*current_setting\('pg_qs\.query_capture_mode', true\)[^;]*current_setting\('pg_qs\.track_utility', true\)/,
  );

  it('turns utility statements off for the session where the admin may', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { client, ran } = fakeClient([], [{ statements: 'off', queryStore: null }]);
    await keepPasswordsOutOfStats(client);
    expect(ran).toEqual([SET, READ]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('skips it and says so where only a superuser may, when the server does not record them', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    for (const statements of ['off', null]) {
      const { client } = fakeClient([SET], [{ statements }]);
      await keepPasswordsOutOfStats(client);
    }
    expect(warned).toHaveBeenCalledTimes(2);
    expect(warned.mock.calls[0]?.[1]).toEqual({ setting: SET, serverValue: 'off' });
    expect(warned.mock.calls[1]?.[1]).toEqual({ setting: SET, serverValue: null });
  });

  it('stops where the server records utility statements and the admin may not turn that off', async () => {
    const { client } = fakeClient([SET], [{ statements: 'on' }]);
    await expect(keepPasswordsOutOfStats(client)).rejects.toThrow(
      'Set the server parameter pg_stat_statements.track_utility to off',
    );
  });

  it("stops where Azure's Query Store captures utility statements, with nothing sent but the setting and the read", async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    for (const [refused, store] of [
      [[], { queryStore: 'top', queryStoreUtility: 'on' }],
      [[], { queryStore: 'all', queryStoreUtility: 'on' }],
      [[], { queryStore: 'top', queryStoreUtility: null }],
      // Also where the session's own setting is skipped.
      [[SET], { queryStore: 'top', queryStoreUtility: 'on' }],
    ] as const) {
      const { client, ran } = fakeClient([...refused], [{ statements: 'off', ...store }]);
      await expect(keepPasswordsOutOfStats(client)).rejects.toThrow(
        'Set the server parameter pg_qs.track_utility to off on the server',
      );
      expect(ran).toEqual([SET, READ]);
    }
  });

  it('goes on where the server has no Query Store, it captures nothing, or it leaves utility statements out', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    for (const store of [
      { queryStore: null, queryStoreUtility: null },
      { queryStore: 'none', queryStoreUtility: 'on' },
      { queryStore: 'top', queryStoreUtility: 'off' },
    ]) {
      const { client } = fakeClient([], [{ statements: 'off', ...store }]);
      await keepPasswordsOutOfStats(client);
    }
    expect(warned).not.toHaveBeenCalled();
  });
});

describe('the migrate step on a server whose admin is not a superuser', () => {
  let database: TestDatabase; // migrated by the test server's admin, which also makes the four roles
  let server: postgres.Sql; // the test server's admin, on its own database
  const suffix = randomBytes(4).toString('hex');
  const roles: string[] = [];
  const databases: string[] = [];

  /** `url` signed in as `user`, on database `name` when one is given. */
  const as = (url: string, user: string, password: string, name?: string) => {
    const target = new URL(url);
    target.username = user;
    target.password = password;
    if (name) target.pathname = `/${name}`;
    return target.href;
  };
  /** `url` on database `name`, as the same user. */
  const on = (url: string, name: string) => {
    const target = new URL(url);
    target.pathname = `/${name}`;
    return target.href;
  };

  beforeAll(async () => {
    database = await createTestDatabase();
    server = postgres(testServerUrl(), { max: 1, onnotice: () => {} });
    // The test server's admin keeps SET and INHERIT on the roles it makes here (Postgres 16 and later
    // give a CREATEROLE admin ADMIN OPTION alone), so it can hand one a database, and drop both.
    await server.unsafe(`set createrole_self_grant = 'set, inherit'`);
  });

  afterAll(async () => {
    for (const name of databases) {
      await server?.unsafe(`drop database if exists ${name} with (force)`);
    }
    for (const name of roles) await server?.unsafe(`drop role if exists ${name}`);
    await server?.end({ timeout: 5 });
    await database?.drop();
  });

  /** A login role on the test server with `attributes` and the password `suffix`, dropped after the file. */
  async function makeRole(name: string, attributes: string): Promise<void> {
    roles.push(name);
    await server.unsafe(`create role ${name} login ${attributes} password '${suffix}'`);
  }

  it('stops before it changes anything when the admin lacks BYPASSRLS, and names it (acceptance step 12)', async () => {
    const name = `ob_nobypass_${suffix}`;
    await makeRole(name, 'nosuperuser createrole createdb nobypassrls');
    const owner = async () =>
      (
        await server`select rolbypassrls, rolcanlogin from pg_roles where rolname = 'onebrain_owner'`
      ).map((row) => ({ ...row }));
    const before = await owner();
    await expect(runMigrations(as(database.url, name, suffix))).rejects.toThrow(
      `The admin role "${name}" lacks BYPASSRLS`,
    );
    expect(await owner()).toEqual(before);
  });

  it('migrates a new database as an admin with CREATEROLE, CREATEDB and BYPASSRLS, which then holds the owner role and no app role', async () => {
    const name = `ob_admin_${suffix}`;
    const db = `ob_admin_db_${suffix}`;
    await makeRole(name, 'nosuperuser createrole createdb bypassrls');
    // The four roles exist already. A CREATEROLE admin holds the roles it made with ADMIN OPTION
    // alone: this one gets just that.
    await server.unsafe(
      `grant onebrain_owner, onebrain_app, onebrain_worker, onebrain_loop to ${name} with admin true, inherit false, set false`,
    );
    databases.push(db);
    await server.unsafe(`create database ${db}`);
    // The extensions a cloud's allow list lets its admin create, made here by the server's admin.
    const extensions = postgres(on(testServerUrl(), db), { max: 1, onnotice: () => {} });
    try {
      await extensions.unsafe('create extension if not exists vector');
      await extensions.unsafe('create extension if not exists pg_stat_statements');
    } finally {
      await extensions.end({ timeout: 5 });
    }
    await server.unsafe(`alter database ${db} owner to ${name}`);

    const url = as(testServerUrl(), name, suffix, db);
    await runMigrations(url);
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const [me] = await admin`select rolsuper from pg_roles where rolname = current_user`;
      expect(me?.rolsuper).toBe(false);
      const owners = await admin`
        select distinct tableowner from pg_tables where schemaname = 'public'`;
      expect(owners.map((row) => row.tableowner)).toEqual(['onebrain_owner']);
      const [boss] = await admin`
        select nspowner::regrole::text as owner from pg_namespace where nspname = 'pgboss'`;
      expect(boss?.owner).toBe('onebrain_owner');
      const [can] = await admin`
        select pg_has_role(current_user, 'onebrain_owner', 'SET') as "ownerSet",
               pg_has_role(current_user, 'onebrain_owner', 'USAGE') as "ownerUsage",
               pg_has_role(current_user, 'onebrain_app', 'SET') as "appSet",
               pg_has_role(current_user, 'onebrain_app', 'USAGE') as "appUsage"`;
      expect({ ...can }).toEqual({
        ownerSet: true,
        ownerUsage: true,
        appSet: false,
        appUsage: false,
      });
      // A table that forces row-level security, read with the owner's privileges and BYPASSRLS.
      const [count] = await admin`select count(*)::int as n from workspaces`;
      expect(count?.n).toBe(0);
    } finally {
      await admin.end({ timeout: 5 });
    }
    // A second run, as every deploy makes, passes too.
    await runMigrations(url);
  }, 120_000);

  // Azure Database for PostgreSQL refuses CREATE EXTENSION vector from any role outside
  // azure_pg_admin, even with IF NOT EXISTS on a database that has it (42501), and the Drizzle
  // migrations run as onebrain_owner. An event trigger refuses it here the same way; making one
  // takes a superuser, so CI's job without one skips this.
  it('migrates where, as on Azure, only the admin may run CREATE EXTENSION, even for one that exists', async () => {
    const [me] = await server`select rolsuper from pg_roles where rolname = current_user`;
    if (!me?.rolsuper) return;
    const name = `ob_azure_${suffix}`;
    const db = `ob_azure_db_${suffix}`;
    await makeRole(name, 'nosuperuser createrole createdb bypassrls');
    await server.unsafe(
      `grant onebrain_owner, onebrain_app, onebrain_worker, onebrain_loop to ${name} with admin true, inherit false, set false`,
    );
    databases.push(db);
    await server.unsafe(`create database ${db} owner ${name}`);
    const superuser = postgres(on(testServerUrl(), db), { max: 1, onnotice: () => {} });
    try {
      // The extensions Azure's allow list lets its admin create, made first.
      await superuser.unsafe('create extension if not exists vector');
      await superuser.unsafe('create extension if not exists pg_stat_statements');
      await superuser.unsafe(`create function refuse_extension() returns event_trigger
        language plpgsql as $$
        begin
          if current_user <> '${name}' then
            raise exception 'only members of "azure_pg_admin" are allowed to use CREATE EXTENSION'
              using errcode = '42501';
          end if;
        end $$`);
      await superuser.unsafe(`create event trigger refuse_extension on ddl_command_start
        when tag in ('CREATE EXTENSION') execute function refuse_extension()`);
      await superuser.unsafe('set role onebrain_owner');
      await expect(superuser.unsafe('create extension if not exists vector')).rejects.toThrow(
        'azure_pg_admin',
      );
    } finally {
      await superuser.end({ timeout: 5 });
    }
    const url = as(testServerUrl(), name, suffix, db);
    await runMigrations(url);
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const [count] = await admin`select count(*)::int as n from workspaces`;
      expect(count?.n).toBe(0);
    } finally {
      await admin.end({ timeout: 5 });
    }
  }, 120_000);

  it('gives a superuser no membership: a self-hosted server keeps its roles as they are', async () => {
    const [me] = await server`select rolsuper from pg_roles where rolname = current_user`;
    // In CI's job without a superuser the test above covers the other side.
    if (!me?.rolsuper) return;
    const [row] = await server`
      select count(*)::int as n from pg_auth_members
       where roleid = 'onebrain_owner'::regrole
         and member = (select oid from pg_roles where rolname = current_user)`;
    expect(row?.n).toBe(0);
  });

  it.runIf(process.env.ONEBRAIN_EXPECT_NO_SUPERUSER === '1')(
    'runs as an admin that is not a superuser, in the CI job that says it does',
    async () => {
      const [me] = await server`
        select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
          from pg_roles where rolname = current_user`;
      expect({ ...me }).toEqual({
        rolsuper: false,
        rolbypassrls: true,
        rolcreaterole: true,
        rolcreatedb: true,
      });
    },
  );
});
