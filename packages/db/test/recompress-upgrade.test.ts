// DEV-16858: a database that ran an earlier head of 341-recompress.sql upgrades.
// Those heads made recompress_state without disk_short (the first one also with a position column,
// and its two rows at migrate time) and recompress_next() without disk_short among what it
// returns. The table is made only if it is not there, and a function's return type cannot change
// in place (42P13), so 341-recompress.sql adds and drops the columns itself and drops the old
// function first. Only development databases ran those heads.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Db, runMigrations } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const COLUMNS = `
  column_name text primary key
    check (column_name in ('source_items.content_enc', 'file_versions.body_enc')),
  %POSITION%
  enabled boolean not null default false,
  rate_mb_per_s integer not null default 20 check (rate_mb_per_s between 1 and 100),
  paused_reason text check (paused_reason in ('backup', 'disk')),
  cursor_workspace uuid,
  cursor_id uuid,
  rows_rewritten bigint not null default 0,
  bytes_before bigint not null default 0,
  bytes_after bigint not null default 0,
  rows_skipped bigint not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()`;

/**
 * What an earlier head's 341-recompress.sql left that the shipped file must change: its table and
 * recompress_next. The other functions kept their arguments and results, so create or replace
 * takes them over.
 */
const earlier = (head: 'first' | 'later') => `
drop function if exists recompress_next();
drop table if exists recompress_state;
create table recompress_state (${COLUMNS.replace('%POSITION%', head === 'first' ? 'position smallint not null unique,' : '')});
${
  head === 'first'
    ? `insert into recompress_state (column_name, position)
       values ('source_items.content_enc', 1), ('file_versions.body_enc', 2);`
    : `insert into recompress_state (column_name)
       values ('source_items.content_enc'), ('file_versions.body_enc');`
}
select onebrain_deploy.row_security('recompress_state');
select onebrain_deploy.policy('recompress_state', 'recompress_state_app', $ddl$
create policy recompress_state_app on recompress_state for select to onebrain_app using (false)
$ddl$);
revoke all on recompress_state from onebrain_app, onebrain_worker, onebrain_loop;
create function recompress_next()
returns table (column_name text, enabled boolean, rate_mb_per_s integer, paused_reason text,
               cursor_workspace uuid, cursor_id uuid, dump_running boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.column_name, coalesce(s.enabled, false), coalesce(s.rate_mb_per_s, 20),
         s.paused_reason, s.cursor_workspace, s.cursor_id, false
    from (values ('source_items.content_enc'::text, 1), ('file_versions.body_enc', 2))
         as c (column_name, position)
    left join recompress_state s on s.column_name = c.column_name
   where s.finished_at is null
   order by c.position
   limit 1
$$;
revoke execute on function recompress_next() from public;
grant execute on function recompress_next() to onebrain_worker;
`;

const WORKSPACE = '00000000-0000-4000-8000-00000000000a';
const ROW = '00000000-0000-4000-8000-00000000000b';

let database: TestDatabase;
let admin: Db;
let worker: Db;
const sqlSource = fileURLToPath(new URL('../sql', import.meta.url));
const folders: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
}, 120_000);
afterAll(async () => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  await database?.drop();
});

/** A copy of sql/, with `files` written over it. */
const folderWith = (files: Record<string, string>) => {
  const folder = mkdtempSync(join(tmpdir(), 'ob-sql-'));
  folders.push(folder);
  cpSync(sqlSource, folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  return folder;
};

const columnsOf = async () =>
  (
    await admin.$client`
      select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'recompress_state' order by ordinal_position`
  ).map((row) => row.column_name as string);
const nextFunction = async () => {
  const [row] = await admin.$client`
    select p.oid::text as oid, pg_get_function_result(p.oid) as result,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
      from pg_proc p where p.oid = to_regprocedure('recompress_next()')`;
  return row;
};

describe('a database that ran an earlier head of 341-recompress.sql', () => {
  it.each([
    ['the first head: a position column, and the rows made at migrate time', 'first'],
    ['a later head: no disk_short, a job started and part way through', 'later'],
  ] as const)('upgrades from %s, keeping where the job was', async (_, head) => {
    await runMigrations(
      database.url,
      undefined,
      folderWith({ '341-recompress.sql': earlier(head) }),
    );
    expect(await columnsOf()).not.toContain('disk_short');
    expect((await nextFunction())?.result).not.toContain('disk_short');
    await admin.$client`
      update recompress_state
         set enabled = true, rate_mb_per_s = 42, cursor_workspace = ${WORKSPACE},
             cursor_id = ${ROW}, rows_rewritten = 5, rows_skipped = 1
       where column_name = 'source_items.content_enc'`;

    await runMigrations(database.url);

    expect(await columnsOf()).toContain('disk_short');
    expect(await columnsOf()).not.toContain('position');
    const shipped = await nextFunction();
    expect(shipped).toMatchObject({ worker: true, app: false, loop: false });
    expect(shipped?.result).toContain('disk_short boolean');
    const [next] = await worker.$client`select * from recompress_next()`;
    expect({ ...next }).toEqual({
      column_name: 'source_items.content_enc',
      enabled: true,
      rate_mb_per_s: 42,
      paused_reason: null,
      disk_short: false,
      cursor_workspace: WORKSPACE,
      cursor_id: ROW,
      dump_running: false,
    });
    const [kept] = await admin.$client`
      select rows_rewritten::int, rows_skipped::int from recompress_state
       where column_name = 'source_items.content_enc'`;
    expect({ ...kept }).toEqual({ rows_rewritten: 5, rows_skipped: 1 });
    // The job's own writes work on the upgraded table: a pause for space, and a start.
    await worker.$client`select recompress_pause('disk')`;
    await admin.$client`select recompress_start(30)`;
    const [after] = await worker.$client`select disk_short, rate_mb_per_s from recompress_next()`;
    expect({ ...after }).toEqual({ disk_short: true, rate_mb_per_s: 30 });

    // A later deploy's run leaves the function as it is: dropped only while its result differs.
    await runMigrations(database.url, undefined, folderWith({ '999-test.sql': `-- ${head}` }));
    expect((await nextFunction())?.oid).toBe(shipped?.oid);
    expect(await columnsOf()).toContain('disk_short');
    await runMigrations(database.url); // the shipped files take the stored hash back
  });
});
