-- DEV-16858: the worker's recompress job rewrites the values DEV-16285 left in format v1 (sealed as
-- they are) in source_items.content_enc and file_versions.body_enc as v2 (compressed, then
-- sealed), in place: the same row, the same id, so the same associated data, the same text and
-- the same keyed hash. It is off until an operator starts it (the three functions at the end). This
-- file holds where it is and the functions it calls. onebrain_worker reads both tables and writes
-- neither (47-worker-policies.sql), so its one write is a definer function, like the erasure's
-- (248, 249). Safe to run again.
--
-- A table made here, not in schema.ts, like loop_locks (87-loop-lock.sql): it belongs to this job
-- alone, holds ids and counts and no content, and a Drizzle migration would collide with the
-- other open pull requests' journal entries. One row per column, made by the first
-- recompress_start, so a migrated database holds none: a dump that is data only loads into a
-- freshly migrated database, where a row this file made would collide with the dump's. Server-wide, so no workspace_id: only the functions below (as the owner) and
-- the operator read or write it.
create table if not exists recompress_state (
  column_name text primary key
    check (column_name in ('source_items.content_enc', 'file_versions.body_enc')),
  enabled boolean not null default false,
  -- MB (1,000,000 bytes) of text a second, the job's pace with its pauses.
  rate_mb_per_s integer not null default 20 check (rate_mb_per_s between 1 and 100),
  -- Why the job waits while enabled: the nightly backup runs, or the volume is short of space.
  paused_reason text check (paused_reason in ('backup', 'disk')),
  -- The volume was short of space at the job's last look, so it starts again only over the
  -- higher floor. Kept apart from paused_reason, which a backup pause overwrites.
  disk_short boolean not null default false,
  -- The last row the pass is done with: the workspace, then the row's id in it. Null workspace:
  -- the pass has not started this column.
  cursor_workspace uuid,
  cursor_id uuid,
  -- This pass: rows rewritten, their stored bytes before and after, and rows read but left as
  -- they were (another write changed or deleted the row in between, or the value did not open).
  rows_rewritten bigint not null default 0,
  bytes_before bigint not null default 0,
  bytes_after bigint not null default 0,
  rows_skipped bigint not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
-- A database that ran an earlier head of this file (development databases only) has the table without disk_short, and the first head's position column,
-- whose not null refuses recompress_start's insert. Guarded, like 306-file-chunk-index.sql: a bare
-- "add column if not exists" takes the table's exclusive lock on every migrate, also when there is
-- nothing to change (DEV-14240).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'recompress_state'
                    and column_name = 'disk_short') then
    alter table recompress_state add column if not exists disk_short boolean not null default false;
  end if;
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'recompress_state'
                and column_name = 'position') then
    alter table recompress_state drop column if exists position;
  end if;
end $$;
select onebrain_deploy.row_security('recompress_state');
-- Every table has a policy for the API role; this one shows it nothing.
select onebrain_deploy.policy('recompress_state', 'recompress_state_app', $ddl$
create policy recompress_state_app on recompress_state for select to onebrain_app using (false)
$ddl$);
-- 0000's default privileges gave onebrain_app and onebrain_worker all four on the new table.
revoke all on recompress_state from onebrain_app, onebrain_worker, onebrain_loop;

-- The column the job works on next: the first one, in order, whose pass has not finished, with its
-- cursor, whether it may run (off before the first start, which makes the rows) and whether it
-- waits for space. None once both passes are done. Also whether a pg_dump is
-- connected to this database: the nightly backup's snapshot keeps vacuum from reclaiming what the
-- job leaves dead until the dump ends, so the job waits for it (application_name is visible to
-- every role in pg_stat_activity; pg_dump sets it to its own name).
--
-- An earlier head's recompress_next returned no disk_short, and create or replace cannot change
-- what a function returns (42P13). So it is dropped first while what it returns differs from the
-- statement below, and a later run keeps it; the grants below are made again with it.
do $$
begin
  if to_regprocedure('public.recompress_next()') is not null
     and pg_get_function_result(to_regprocedure('public.recompress_next()'))
         <> 'TABLE(column_name text, enabled boolean, rate_mb_per_s integer, paused_reason text, '
            'disk_short boolean, cursor_workspace uuid, cursor_id uuid, dump_running boolean)' then
    drop function public.recompress_next();
  end if;
end $$;
create or replace function recompress_next()
returns table (column_name text, enabled boolean, rate_mb_per_s integer, paused_reason text,
               disk_short boolean, cursor_workspace uuid, cursor_id uuid, dump_running boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.column_name, coalesce(s.enabled, false), coalesce(s.rate_mb_per_s, 20),
         s.paused_reason, coalesce(s.disk_short, false), s.cursor_workspace, s.cursor_id,
         exists (select 1 from pg_stat_activity a
                  where a.datname = current_database() and a.application_name = 'pg_dump')
    from (values ('source_items.content_enc'::text, 1), ('file_versions.body_enc', 2))
         as c (column_name, position)
    left join recompress_state s on s.column_name = c.column_name
   where s.finished_at is null
   order by c.position
   limit 1
$$;
revoke execute on function recompress_next() from public;
grant execute on function recompress_next() to onebrain_worker;

-- The first workspace after p_after, by id, whose key is active. A revoked key's values cannot be
-- opened again, so its workspace is passed over.
create or replace function recompress_next_workspace(p_after uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select k.workspace_id from workspace_keys k
   where k.state = 'active' and k.workspace_id > p_after
   order by k.workspace_id
   limit 1
$$;
revoke execute on function recompress_next_workspace(uuid) from public;
grant execute on function recompress_next_workspace(uuid) to onebrain_worker;

-- One row's v1 value replaced by its v2 value, in the transaction's workspace, only while the row
-- still holds p_old, the bytes the job read: an erasure, a purge or a delete that commits in
-- between wins, and the job counts the row skipped. The workspace's key row is locked for share
-- first, as every chunk write does (lock_workspace_key, 47-worker-policies.sql): a revoke waits for
-- the batch to commit, or the write sees it and writes nothing. Answers whether it wrote.
--
-- It is the worker's one write to either table, so it rewrites nothing else. v1 and v2 are
-- version (1 byte: 1 or 2), key generation (2), nonce (12), the sealed bytes and tag (16)
-- (packages/domain/src/crypto/aes.ts): p_old must be v1 of 31 bytes or more, and p_new v2 of the
-- same key generation, whichever it is, and 32 bytes or more (brotli writes at least one byte, so a
-- v2 value of 31 never opens). Anything else is a bug in the job: 22023, and the batch rolls back.
-- While the job is stopped it writes nothing either: 55000, so a stop that lands in the middle of
-- a batch rolls the batch back and the job ends its run.
create or replace function recompress_set(p_column text, p_id uuid, p_old bytea, p_new bytea)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  if p_column is null
     or p_column not in ('source_items.content_enc', 'file_versions.body_enc') then
    raise exception 'recompress rewrites source_items.content_enc and file_versions.body_enc only'
      using errcode = '22023';
  end if;
  if p_old is null or p_new is null
     or octet_length(p_old) < 31 or octet_length(p_new) < 32
     or substring(p_old from 1 for 1) <> '\x01'::bytea
     or substring(p_new from 1 for 1) <> '\x02'::bytea
     or substring(p_new from 2 for 2) <> substring(p_old from 2 for 2) then
    raise exception 'recompress replaces a v1 value with a v2 value of its key generation only'
      using errcode = '22023';
  end if;
  if not exists (select 1 from recompress_state s where s.column_name = p_column and s.enabled) then
    raise exception 'the recompress job is stopped' using errcode = '55000';
  end if;
  if (select k.state from workspace_keys k where k.workspace_id = v_ws for share)
     is distinct from 'active' then
    return false;
  end if;
  if p_column = 'source_items.content_enc' then
    update source_items s set content_enc = p_new
     where s.workspace_id = v_ws and s.id = p_id and s.content_enc = p_old;
  else
    update file_versions v set body_enc = p_new
     where v.workspace_id = v_ws and v.id = p_id and v.body_enc = p_old;
  end if;
  return found;
end $$;
revoke execute on function recompress_set(text, uuid, bytea, bytea) from public;
grant execute on function recompress_set(text, uuid, bytea, bytea) to onebrain_worker;

-- A batch's progress, called in the batch's own transaction: the cursor moves to (p_workspace,
-- p_id) and the counts add up, so the batch's writes and its progress commit together and a crash
-- resumes after the last batch that committed. p_finished ends the column's pass.
create or replace function recompress_save(
  p_column text, p_workspace uuid, p_id uuid, p_rewritten integer, p_bytes_before bigint,
  p_bytes_after bigint, p_skipped integer, p_finished boolean
) returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update recompress_state s
     set cursor_workspace = p_workspace, cursor_id = p_id,
         rows_rewritten = s.rows_rewritten + p_rewritten,
         bytes_before = s.bytes_before + p_bytes_before,
         bytes_after = s.bytes_after + p_bytes_after,
         rows_skipped = s.rows_skipped + p_skipped,
         started_at = coalesce(s.started_at, now()),
         finished_at = case when p_finished then now() end,
         updated_at = now()
   where s.column_name = p_column and s.finished_at is null
$$;
revoke execute on function recompress_save(text, uuid, uuid, integer, bigint, bigint, integer, boolean)
  from public;
grant execute on function recompress_save(text, uuid, uuid, integer, bigint, bigint, integer, boolean)
  to onebrain_worker;

-- Why the job waits, or null once it runs again, shown by recompress_status. 'disk' also marks the
-- volume short (disk_short), and only a run again (null) clears it: a 'backup' pause in between
-- keeps it, so once stopped for space the job starts again only over the higher floor.
create or replace function recompress_pause(p_reason text) returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update recompress_state s
     set paused_reason = p_reason,
         disk_short = case when p_reason = 'disk' then true
                           when p_reason is null then false
                           else s.disk_short end,
         updated_at = now()
   where s.paused_reason is distinct from p_reason
$$;
revoke execute on function recompress_pause(text) from public;
grant execute on function recompress_pause(text) to onebrain_worker;

-- The operator's three, run as the database's superuser: no app
-- role may call them.
--
-- Starts the job, or changes its pace while it runs. A pass that finished starts again from the
-- first workspace with its counts at zero, so a second pass shows what was left (nothing, once
-- the first one ran through). The job picks it up within a minute.
create or replace function recompress_start(p_rate_mb_per_s integer default 20) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  insert into recompress_state (column_name)
  values ('source_items.content_enc'), ('file_versions.body_enc')
  on conflict (column_name) do nothing;
  if not exists (select 1 from recompress_state s where s.finished_at is null) then
    update recompress_state s
       set cursor_workspace = null, cursor_id = null, rows_rewritten = 0, bytes_before = 0,
           bytes_after = 0, rows_skipped = 0, started_at = null, finished_at = null;
  end if;
  update recompress_state s
     set enabled = true, rate_mb_per_s = p_rate_mb_per_s, updated_at = now();
end $$;
revoke execute on function recompress_start(integer) from public;

-- Stops the job within a row: recompress_set refuses from then on, so the batch it is on rolls back,
-- unless it has written its last row (then it commits whole, its rows and cursor together), and
-- the run ends. recompress_start resumes it after the last batch that committed.
create or replace function recompress_stop() returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update recompress_state s set enabled = false, updated_at = now()
$$;
revoke execute on function recompress_stop() from public;

-- Where the job is, per column: what this pass rewrote (rows, stored bytes before and after) and
-- skipped, what is left (v1 values of 1,055 bytes or more, the 31 bytes v1 adds to 1,024 bytes of
-- text, in workspaces whose key is active: what the job can still rewrite), and how far vacuum is
-- behind on the column's TOAST table, where the old values lie dead until it runs. Reading what is
-- left looks at every row's first stored byte (one TOAST chunk each): seconds to a minute.
create or replace function recompress_status()
returns table (column_name text, enabled boolean, paused_reason text, rate_mb_per_s integer,
               rows_rewritten bigint, bytes_before bigint, bytes_after bigint,
               rows_skipped bigint, rows_left bigint, bytes_left bigint,
               cursor_workspace uuid, cursor_id uuid, started_at timestamptz,
               finished_at timestamptz, updated_at timestamptz, toast_dead_tuples bigint,
               toast_last_vacuum timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  with left_rows as (
    select 'source_items.content_enc' as column_name, count(*) as n,
           coalesce(sum(octet_length(s.content_enc)), 0) as bytes
      from source_items s
      join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
     where octet_length(s.content_enc) between 1055 and 33554463
       and substring(s.content_enc from 1 for 1) = '\x01'::bytea
    union all
    select 'file_versions.body_enc', count(*), coalesce(sum(octet_length(v.body_enc)), 0)
      from file_versions v
      join workspace_keys k on k.workspace_id = v.workspace_id and k.state = 'active'
     where octet_length(v.body_enc) between 1055 and 33554463
       and substring(v.body_enc from 1 for 1) = '\x01'::bytea
  ),
  toast as (
    select 'source_items.content_enc' as column_name, 'source_items'::regclass as rel,
           1 as position
    union all
    select 'file_versions.body_enc', 'file_versions'::regclass, 2
  )
  -- Before the first start there is no row: off, nothing done, and what is left.
  select t.column_name, coalesce(s.enabled, false), s.paused_reason, s.rate_mb_per_s,
         coalesce(s.rows_rewritten, 0), coalesce(s.bytes_before, 0), coalesce(s.bytes_after, 0),
         coalesce(s.rows_skipped, 0), l.n, l.bytes, s.cursor_workspace, s.cursor_id,
         s.started_at, s.finished_at, s.updated_at, st.n_dead_tup,
         greatest(st.last_vacuum, st.last_autovacuum)
    from toast t
    join left_rows l on l.column_name = t.column_name
    left join recompress_state s on s.column_name = t.column_name
    left join pg_class c on c.oid = t.rel
    left join pg_stat_all_tables st on st.relid = c.reltoastrelid
   order by t.position
$$;
revoke execute on function recompress_status() from public;
