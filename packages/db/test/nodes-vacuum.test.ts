// packages/db/sql/05-nodes-vacuum.sql (DEV-37712): nodes is vacuumed after 100 changed or 200 new rows,
// so the list of what a caller may read keeps coming from its index alone. The deploy that brings the
// setting waits for no vacuum that waits for it, and every deploy after it leaves nodes alone.
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runMigrations, type Sql } from '../src/index.ts';
import { sqlFileOrder } from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const SQL = fileURLToPath(new URL('../sql', import.meta.url));
const FILE = '05-nodes-vacuum.sql';
const SETTINGS = {
  autovacuum_vacuum_threshold: '100',
  autovacuum_vacuum_scale_factor: '0',
  autovacuum_vacuum_insert_threshold: '200',
  autovacuum_vacuum_insert_scale_factor: '0',
};
/** The lock a held deploy waits for in the middle of its files. */
const GATE = 37_712;
/** One try with a short wait: a lock that conflicts fails the run with 55P03. */
const ONCE = { timeoutMs: 200, attempts: 1, retryWaitMs: 50, maxRetryWaitMs: 50 };

let database: TestDatabase;
let admin: Sql;
const folders: string[] = [];

/** sql/ with one more file, so that all of them run again, after `change` has had its way with it. */
function changed(change: (folder: string) => void = () => {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'ob-nodes-vacuum-'));
  folders.push(folder);
  cpSync(SQL, folder, { recursive: true });
  writeFileSync(join(folder, '999-test.sql'), `select 1;\n-- ${Math.random()}\n`);
  change(folder);
  return folder;
}
/** What nodes has of its own, by name. */
async function settings(): Promise<Record<string, string>> {
  const rows = await admin`
    select o.option_name as name, o.option_value as value
      from pg_class c, pg_options_to_table(c.reloptions) o where c.oid = 'public.nodes'::regclass`;
  return Object.fromEntries(rows.map((row) => [row.name, row.value]));
}
/** nodes as a database has it that was migrated before the file was there. */
const reset = () =>
  admin.unsafe(`alter table nodes reset (${Object.keys(SETTINGS).join(', ')}, fillfactor)`);

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waited 20 seconds for a lock wait');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
});
afterAll(async () => {
  await database?.drop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

it('is set after a migrate', async () => {
  expect(await settings()).toEqual(SETTINGS);
});

it('is set by the next deploy on a database from before the file', async () => {
  await reset();
  await runMigrations(
    database.url,
    undefined,
    changed((folder) => rmSync(join(folder, FILE))),
  );
  expect(await settings()).toEqual({});
  await runMigrations(database.url);
  expect(await settings()).toEqual(SETTINGS);
});

it('is set again where one of the four is not what the file says, and leaves other settings', async () => {
  await admin`alter table nodes set (autovacuum_vacuum_threshold = 5000, fillfactor = 90)`;
  await admin`alter table nodes reset (autovacuum_vacuum_insert_scale_factor)`;
  await runMigrations(database.url, undefined, changed());
  expect(await settings()).toEqual({ ...SETTINGS, fillfactor: '90' });
  await admin`alter table nodes reset (fillfactor)`;
});

it('takes no lock on nodes in a later run, whatever other file changed', async () => {
  await runMigrations(database.url);
  // What a vacuum holds, and the weakest lock that `alter table ... set` waits for.
  const holder = await admin.reserve();
  try {
    await holder`begin`;
    await holder`lock table nodes in share update exclusive mode`;
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runMigrations(database.url, ONCE, changed());
      const lines = logged.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line.includes('Ran the sql/ files'))).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
    await holder`rollback`;
    // The same lock stops the run that has something to set, so the one above did not ask for it.
    await reset();
    await holder`begin`;
    await holder`lock table nodes in share update exclusive mode`;
    await expect(runMigrations(database.url, ONCE, changed())).rejects.toMatchObject({
      code: '55P03',
    });
  } finally {
    await holder`rollback`;
    holder.release();
  }
  await runMigrations(database.url, undefined, changed());
  expect(await settings()).toEqual(SETTINGS);
});

it('comes before 30-access.sql and before every file that grants on nodes', () => {
  const files = sqlFileOrder(readdirSync(SQL).filter((file) => file.endsWith('.sql')));
  const at = files.indexOf(FILE);
  expect(at).toBeGreaterThan(-1);
  expect(at).toBeLessThan(files.indexOf('30-access.sql'));
  // A grant or a revoke changes the row of nodes in pg_class (the test below has what comes of it).
  const grants = (file: string) =>
    /\b(grant|revoke)\b[^;]*\bon\s+(?!function|schema)[^;]*\b(nodes|all tables)\b/i.test(
      readFileSync(join(SQL, file), 'utf8').replace(/--.*$/gm, ''),
    );
  expect(files.filter(grants)).toContain('71-loop-role.sql');
  expect(files.slice(0, at).filter(grants)).toEqual([]);
});

// Why it comes that early. A vacuum of nodes that ends while a deploy is open writes the row of nodes in
// pg_class, which the deploy's grants have changed: it waits for the deploy, with its lock on nodes held.
// A deploy that asks for that same lock after its grants waits for the vacuum, and one of them loses.
it.each([
  { place: 'where it is', name: FILE, lost: [] },
  { place: 'after the grants', name: '442-nodes-vacuum.sql', lost: ['40P01'] },
])(
  'a vacuum during the deploy that sets it, with the file $place: deadlocks $lost',
  async ({ name, lost }) => {
    await reset();
    const gate = await admin.reserve();
    const vacuum = await admin.reserve();
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const codes: unknown[] = [];
    let deploy: Promise<void> = Promise.resolve();
    try {
      await gate`select pg_advisory_lock(${GATE})`;
      const folder = changed((at) => {
        renameSync(join(at, FILE), join(at, name));
        writeFileSync(join(at, '400-gate.sql'), `select pg_advisory_xact_lock(${GATE});`);
      });
      const lock = { timeoutMs: 10_000, attempts: 3, retryWaitMs: 50, maxRetryWaitMs: 50 };
      deploy = runMigrations(database.url, lock, folder);
      deploy.catch(() => {}); // awaited below
      const waits = async (pid: number | null) =>
        (
          await gate`
          select 1 from pg_locks where not granted
             and database is not distinct from (select oid from pg_database where datname = current_database())
             and locktype = 'advisory' and objid = ${GATE} and ${pid}::int is null
          union all
          select 1 from pg_locks where not granted and pid = ${pid}::int`
        ).length > 0;
      await until(() => waits(null));
      const [backend] = await vacuum`select pg_backend_pid() as pid`;
      const vacuumed = vacuum.unsafe('vacuum nodes').then(
        () => {},
        (error: { code?: string }) => codes.push(error.code),
      );
      await until(() => waits(backend?.pid));
      await gate`select pg_advisory_unlock(${GATE})`;
      await deploy;
      await vacuumed;
      for (const [line] of logged.mock.calls) {
        if (String(line).includes('lost a deadlock')) codes.push(JSON.parse(String(line)).code);
      }
      expect(codes).toEqual(lost);
      expect(await settings()).toEqual(SETTINGS);
    } finally {
      logged.mockRestore();
      await gate`select pg_advisory_unlock_all()`;
      await deploy.catch(() => {});
      gate.release();
      vacuum.release();
    }
  },
  60_000,
);
