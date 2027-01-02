// Test databases are copies of one migrated template a run (packages/db/src/testing.ts, DEV-34261).
// Every test here builds templates of its own names, never the run's, and drops them.
import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../src/migrate.ts';
import {
  buildTemplate,
  createTestDatabase,
  dropTemplate,
  newTemplateName,
  TEMPLATE_MARK_VARIABLE,
  TEMPLATE_VARIABLE,
  type TestDatabase,
  testServerUrl,
} from '../src/testing.ts';
import setup from './support/template-run.ts';

const quiet = { max: 1, onnotice: () => {} };

/**
 * What a test sees of a database, read as its admin: the relations with their owners, row-level
 * security and grants, the policies, functions, triggers, schemas, extensions and default
 * privileges, the privileges and settings on the database itself (a copy takes neither from its
 * template), the rows in every table (the stored hash, Drizzle's list, pg-boss's own) and where the
 * sequences stand. Ids and times of making are left
 * out: they differ between any two migrations.
 */
async function makeUp(url: string): Promise<Record<string, unknown>> {
  const sql = postgres(url, quiet);
  const lines = async (query: string) =>
    (await sql.unsafe<{ line: string }[]>(query)).map((row) => row.line).sort();
  const own = `n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')`;
  try {
    const relations = await lines(`
      select format('%s %s owner=%s rls=%s force=%s acl=%s', c.oid::regclass, c.relkind,
                    c.relowner::regrole, c.relrowsecurity, c.relforcerowsecurity, c.relacl) as line
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where ${own} and n.nspname not like 'pg_temp%'`);
    const rows: string[] = [];
    for (const relation of await sql<{ name: string }[]>`
      select c.oid::regclass::text as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public', 'pgboss', 'onebrain_deploy', 'drizzle') and c.relkind in ('r', 'p')`) {
      // Every column but the times a row was made or changed, which a copy takes from its template.
      const read = await sql.unsafe<{ row: Record<string, unknown> }[]>(
        `select to_jsonb(t) as row from ${relation.name} t`,
      );
      for (const { row } of read) {
        // pg-boss's row for the process that installed the queues, which stopped: its id, pid and
        // memory differ between any two migrations, and no test reads them.
        if (relation.name === 'pgboss.instance') {
          rows.push(`${relation.name} stopped=${row.stopped_on !== null}`);
          continue;
        }
        const kept = Object.entries(row).filter(([column]) => !/_(on|at)$/.test(column));
        rows.push(`${relation.name} ${JSON.stringify(Object.fromEntries(kept))}`);
      }
    }
    return {
      relations,
      rows: rows.sort(),
      sequences: await lines(
        `select format('%s.%s %s', schemaname, sequencename, last_value) as line from pg_sequences`,
      ),
      policies: await lines(`
        select format('%s.%s %s %s %s %s using(%s) check(%s)', schemaname, tablename, policyname,
                      permissive, roles, cmd, qual, with_check) as line from pg_policies`),
      functions: await lines(`
        select format('%s secdef=%s config=%s acl=%s owner=%s %s', p.oid::regprocedure, p.prosecdef,
                      p.proconfig, p.proacl, p.proowner::regrole, md5(p.prosrc)) as line
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace where ${own}`),
      triggers: await lines(`
        select format('%s %s', pg_get_triggerdef(t.oid), t.tgenabled) as line
          from pg_trigger t where not t.tgisinternal`),
      schemas: await lines(`
        select format('%s owner=%s acl=%s', n.nspname, n.nspowner::regrole, n.nspacl) as line
          from pg_namespace n where ${own} and n.nspname not like 'pg_temp%'
           and n.nspname not like 'pg_toast_temp%'`),
      extensions: await lines(`
        select format('%s %s %s', extname, extversion, extnamespace::regnamespace) as line
          from pg_extension`),
      defaults: await lines(`
        select format('%s %s %s %s', defaclrole::regrole, defaclnamespace::regnamespace,
                      defaclobjtype, defaclacl) as line from pg_default_acl`),
      database: await lines(`
        select format('%s %s %s', r, p, has_database_privilege(r, current_database(), p)) as line
          from unnest(array['public', 'onebrain_owner', 'onebrain_app', 'onebrain_worker',
                            'onebrain_loop']) as r,
               unnest(array['create', 'temporary', 'connect']) as p`),
      settings: await lines(`
        select format('%s %s', case setrole when 0 then 'every role' else setrole::regrole::text end,
                      setconfig) as line from pg_db_role_setting
         where setdatabase = (select oid from pg_database where datname = current_database())`),
    };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

let server: postgres.Sql;
const templates: string[] = [];
const databases: TestDatabase[] = [];
const folders: string[] = [];

/** A template name this file drops when it ends. */
const ownTemplate = () => {
  const name = newTemplateName();
  templates.push(name);
  return name;
};
/** Whether the server has a database of this name. */
const exists = async (name: string) =>
  (await server`select 1 from pg_database where datname = ${name}`).length > 0;
/** The privileges on database `name`, one entry each. */
const grantsOn = async (name: string) => {
  const [row] = await server<{ owner: string; acl: string[] | null }[]>`
    select datdba::regrole::text as owner, datacl::text[] as acl from pg_database where datname = ${name}`;
  return { owner: row?.owner, acl: [...(row?.acl ?? [])].sort() };
};
/** createTestDatabase from `template`, dropped when this file ends. */
const copyOf = async (template: string) => {
  vi.stubEnv(TEMPLATE_VARIABLE, template);
  const database = await createTestDatabase();
  databases.push(database);
  return database;
};

beforeAll(() => {
  server = postgres(testServerUrl(), quiet);
});
// No test here marks the run's own template as used.
beforeEach(() => {
  vi.stubEnv(TEMPLATE_MARK_VARIABLE, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()));
  for (const name of templates) await dropTemplate(testServerUrl(), name);
  await server?.end({ timeout: 5 });
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('a test database copied from the template', () => {
  let template: string;
  let reference: Record<string, unknown>; // a database the migrate step made itself

  beforeAll(async () => {
    template = ownTemplate();
    await buildTemplate(testServerUrl(), template);
    const migrated = await createTestDatabase({ migrate: true });
    databases.push(migrated);
    reference = await makeUp(migrated.url);
  }, 120_000);

  it("holds the template's privileges on the database itself: the owner role may create, no role may make a temporary table", async () => {
    const copy = await copyOf(template);
    const name = new URL(copy.url).pathname.slice(1);
    const own = await grantsOn(name);
    expect(own).toEqual(await grantsOn(template));
    expect(own.acl.length).toBeGreaterThan(0);
    expect((await makeUp(copy.url)).database).toEqual(reference.database);
  });

  it('is what a migration makes, as far as a test can see', async () => {
    const copy = await copyOf(template);
    expect(await makeUp(copy.url)).toEqual(reference);
  });

  it('can be migrated again, and the migrate step then finds the sql/ files it has', async () => {
    const copy = await copyOf(template);
    await runMigrations(copy.url);
    // What a second run adds anywhere: pg-boss's row for the process that installed the queues.
    const rows = [...(reference.rows as string[]), 'pgboss.instance stopped=true'].sort();
    expect(await makeUp(copy.url)).toEqual({ ...reference, rows });
  });

  it('takes no connection to the template, so a copy never waits for one', async () => {
    const [row] = await server<{ allowed: boolean }[]>`
      select datallowconn as allowed from pg_database where datname = ${template}`;
    expect(row?.allowed).toBe(false);
    const copy = await copyOf(template);
    const [own] = await server<{ allowed: boolean }[]>`
      select datallowconn as allowed from pg_database where datname = ${new URL(copy.url).pathname.slice(1)}`;
    expect(own?.allowed).toBe(true);
  });

  it('is migrated on its own where a test asks for that, and no template is built for it', async () => {
    const unused = ownTemplate();
    vi.stubEnv(TEMPLATE_VARIABLE, unused);
    const database = await createTestDatabase({ migrate: true });
    databases.push(database);
    expect(await exists(unused)).toBe(false);
    expect(await exists(`${unused}_build`)).toBe(false);
    expect(await makeUp(database.url)).toEqual(reference);
  });
});

describe('the template', () => {
  it('is never copied half built: a builder killed in the middle leaves it for the next, and eight builders at once make it once', async () => {
    const template = ownTemplate();
    const building = `${template}_build`;
    // The real sql/ files and one more that never ends, so the child is killed inside the step.
    const folder = mkdtempSync(join(tmpdir(), 'ob-template-'));
    folders.push(folder);
    cpSync(fileURLToPath(new URL('../sql', import.meta.url)), folder, { recursive: true });
    writeFileSync(join(folder, '999-never-ends.sql'), 'select pg_sleep(600);\n');
    const testing = pathToFileURL(fileURLToPath(new URL('../src/testing.ts', import.meta.url)));
    const migrate = pathToFileURL(fileURLToPath(new URL('../src/migrate.ts', import.meta.url)));
    const script = `
      import { buildTemplate } from ${JSON.stringify(testing.href)};
      import { runMigrations } from ${JSON.stringify(migrate.href)};
      await buildTemplate(process.env.SERVER, process.env.TEMPLATE,
        (url) => runMigrations(url, undefined, process.env.FOLDER));`;
    const child: ChildProcess = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, SERVER: testServerUrl(), TEMPLATE: template, FOLDER: folder },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const sleeping = async () =>
      (
        await server`
          select 1 from pg_stat_activity
           where datname in (${template}, ${building}) and query like '%pg_sleep(600)%'`
      ).length > 0;
    try {
      const deadline = Date.now() + 60_000;
      while (!(await sleeping())) {
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`The builder never reached the file that never ends: ${stderr}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    expect(await exists(template)).toBe(false);
    expect(await exists(building)).toBe(true);

    let builds = 0;
    const counted = (url: string) => {
      builds++;
      return runMigrations(url);
    };
    const builders = await Promise.allSettled(
      Array.from({ length: 8 }, () => buildTemplate(testServerUrl(), template, counted)),
    );
    expect(builders.map((result) => result.status)).toEqual(Array(8).fill('fulfilled'));
    expect(builds).toBe(1);
    expect(await exists(template)).toBe(true);
    expect(await exists(building)).toBe(false);

    const migrated = await createTestDatabase({ migrate: true });
    databases.push(migrated);
    const reference = await makeUp(migrated.url);
    vi.stubEnv(TEMPLATE_VARIABLE, template);
    const copies = await Promise.allSettled(Array.from({ length: 8 }, () => createTestDatabase()));
    for (const copy of copies) if (copy.status === 'fulfilled') databases.push(copy.value);
    expect(copies.map((result) => result.status)).toEqual(Array(8).fill('fulfilled'));
    for (const copy of copies) {
      if (copy.status === 'fulfilled') expect(await makeUp(copy.value.url)).toEqual(reference);
    }
  }, 180_000);

  it('is asked for again by the next test after a build that failed', async () => {
    // The builder drops what it finds under this name, which Postgres refuses for a template database.
    const template = ownTemplate();
    const building = `${template}_build`;
    await server.unsafe(`create database ${building} is_template true`);
    vi.stubEnv(TEMPLATE_VARIABLE, template);
    try {
      await expect(createTestDatabase()).rejects.toThrow('cannot drop a template database');
    } finally {
      await server.unsafe(`alter database ${building} is_template false`);
    }
    databases.push(await createTestDatabase());
    expect(await exists(template)).toBe(true);
    expect(await exists(building)).toBe(false);
  }, 120_000);
});

describe("the run's setup (packages/db/test/support/template-run.ts)", () => {
  // setup() names the run's template in the environment, as for the test processes: stubbed
  // first, so afterEach puts the run's own names back.
  const start = () => {
    vi.stubEnv(TEMPLATE_VARIABLE, '');
    vi.stubEnv(TEMPLATE_MARK_VARIABLE, '');
    const reruns: (() => unknown)[] = [];
    const teardown = setup({ onTestsRerun: (handler) => reruns.push(() => handler([])) });
    const template = process.env[TEMPLATE_VARIABLE] as string;
    templates.push(template);
    /** What watch mode does before it runs the tests again: the run's new names. */
    const rerun = () => {
      for (const handler of reruns) handler();
      const again = process.env[TEMPLATE_VARIABLE] as string;
      templates.push(again);
      return { template: again, mark: process.env[TEMPLATE_MARK_VARIABLE] as string };
    };
    return { teardown, template, mark: process.env[TEMPLATE_MARK_VARIABLE] as string, rerun };
  };

  it('builds nothing for a run that asks for no database, and connects to no Postgres when it ends', async () => {
    const run = start();
    expect(run.template).toMatch(/^onebrain_test_template_[0-9a-f]{12}$/);
    expect(await exists(run.template)).toBe(false);
    expect(existsSync(run.mark)).toBe(false);
    // Nothing listens on port 1: a teardown that connected would fail.
    vi.stubEnv('DATABASE_URL', 'postgres://nobody:nothing@127.0.0.1:1/nothing');
    await expect(run.teardown()).resolves.toBeUndefined();
  });

  it('builds the template for the first database a test asks for, and drops it and a half-built one when the run ends, and no other', async () => {
    const run = start();
    const database = await createTestDatabase();
    databases.push(database);
    expect(await exists(run.template)).toBe(true);
    expect(existsSync(run.mark)).toBe(true);
    // As a builder killed in the middle leaves it, and a database of another run's.
    const other = ownTemplate();
    await server.unsafe(`create database ${run.template}_build`);
    await server.unsafe(`create database ${other}`);
    await run.teardown();
    expect(await exists(run.template)).toBe(false);
    expect(await exists(`${run.template}_build`)).toBe(false);
    expect(existsSync(run.mark)).toBe(false);
    expect(await exists(other)).toBe(true);
    expect(await exists(new URL(database.url).pathname.slice(1))).toBe(true);
  }, 120_000);

  it('gives each rerun in watch mode a template of its own, so it copies the sql/ files as they are then, and drops them all at the end', async () => {
    const run = start();
    databases.push(await createTestDatabase());
    const next = run.rerun();
    expect(next.template).not.toBe(run.template);
    databases.push(await createTestDatabase());
    expect(await exists(run.template)).toBe(true);
    expect(await exists(next.template)).toBe(true);
    await run.teardown();
    expect(await exists(run.template)).toBe(false);
    expect(await exists(next.template)).toBe(false);
    expect(existsSync(run.mark) || existsSync(next.mark)).toBe(false);
  }, 120_000);
});

it("names each template anew, short enough for Postgres with the builder's suffix", () => {
  const names = new Set(Array.from({ length: 100 }, newTemplateName));
  expect(names.size).toBe(100);
  for (const name of names) {
    expect(name).toMatch(/^onebrain_test_template_[0-9a-f]{12}$/);
    expect(`${name}_build`.length).toBeLessThanOrEqual(63);
  }
});
