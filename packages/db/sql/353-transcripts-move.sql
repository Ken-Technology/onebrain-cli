-- Task 18 (cloud, DEV-20381): the worker's transcripts-move job moves the bodies of stored
-- sessions from source_items.content_enc to the transcripts area of the file store, as the same
-- sealed bytes (an object holds exactly what encryptField wrote for the column, with the row's id
-- as associated data), under the key '<workspace id>/<content_blob>'. Per row it writes the
-- object, reads it back, compares, and only then empties the column and sets content_blob and
-- content_bytes (moveTranscripts, packages/domain/src/backfill/transcripts-move.ts). It is off
-- until an operator starts it, as recompress is (341-recompress.sql). onebrain_worker reads
-- source_items and writes it only through transcripts_move_set. Safe to run again.
--
-- Start it only on a build that reads every body through readSourceBody
-- (packages/domain/src/sources/body.ts) and whose erasure writes a masked body to the store
-- (packages/domain/src/erasure/run.ts): an older build cannot read a moved body, so roll forward,
-- never back past it. A worker with no transcripts store (FILE_STORE local and TRANSCRIPTS_DIR
-- unset) never moves anything.
--
-- A table made here, not in schema.ts, like recompress_state: it belongs to this job alone, holds
-- counts and no content, and is server-wide, so it has no workspace_id. One row, made by the first
-- transcripts_move_start, so a migrated database holds none and a dump's row loads into it.
create table if not exists transcripts_move_state (
  only_row boolean primary key default true check (only_row),
  enabled boolean not null default false,
  -- This pass: rows moved, their stored bytes, and rows left as they were (changed in between, or
  -- an object that did not read back as written).
  rows_moved bigint not null default 0,
  bytes_moved bigint not null default 0,
  rows_skipped bigint not null default 0,
  started_at timestamptz,
  -- Set when a run walked every workspace and moved nothing: the job then waits for a new start.
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
select onebrain_deploy.row_security('transcripts_move_state');
-- Every table has a policy for the API role; this one shows it nothing.
select onebrain_deploy.policy('transcripts_move_state', 'transcripts_move_state_app', $ddl$
create policy transcripts_move_state_app on transcripts_move_state for select to onebrain_app using (false)
$ddl$);
-- 0000's default privileges gave onebrain_app and onebrain_worker all four on the new table.
revoke all on transcripts_move_state from onebrain_app, onebrain_worker, onebrain_loop;

-- At the start of each batch, in the batch's transaction: whether the job may move. The state row
-- stays locked until the batch commits, so a stop waits for the batch it lands in, and a second
-- run whose batch finds the row locked answers false and ends. False before the first start,
-- while stopped, and once the pass finished.
create or replace function transcripts_move_claim() returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_on boolean;
begin
  select s.enabled and s.finished_at is null into v_on
    from transcripts_move_state s
     for update skip locked;
  return coalesce(v_on, false);
end $$;

-- One session's body moved, in the transaction's workspace: content_enc emptied, content_blob and
-- content_bytes set, only while the row still holds p_old, the bytes the job read and wrote to
-- the store. An erasure, a delete or a removal that commits in between wins: the job is told
-- false and deletes its object. The workspace's key row is locked for share first, as every
-- worker write does: a revoke waits for the batch, or the write sees it and writes nothing.
create or replace function transcripts_move_set(p_id uuid, p_old bytea, p_blob uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  if p_old is null or p_blob is null then
    raise exception 'transcripts_move_set takes the bytes moved and their blob' using errcode = '22023';
  end if;
  if not exists (select 1 from transcripts_move_state s where s.enabled) then
    raise exception 'the transcripts move is stopped' using errcode = '55000';
  end if;
  if (select k.state from workspace_keys k where k.workspace_id = v_ws for share)
     is distinct from 'active' then
    return false;
  end if;
  update source_items s
     set content_enc = null, content_blob = p_blob, content_bytes = octet_length(p_old)
   where s.workspace_id = v_ws and s.id = p_id and s.kind = 'session'
     and s.content_removed_at is null and s.content_blob is null and s.content_enc = p_old;
  return found;
end $$;

-- A batch's counts, in the batch's transaction.
create or replace function transcripts_move_save(p_moved integer, p_bytes bigint, p_skipped integer)
returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update transcripts_move_state s
     set rows_moved = s.rows_moved + p_moved, bytes_moved = s.bytes_moved + p_bytes,
         rows_skipped = s.rows_skipped + p_skipped, started_at = coalesce(s.started_at, now()),
         updated_at = now()
$$;

-- The pass is through: a run walked every workspace and moved nothing.
create or replace function transcripts_move_finish() returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update transcripts_move_state s set finished_at = now(), updated_at = now()
   where s.enabled and s.finished_at is null
$$;

revoke execute on function transcripts_move_claim(), transcripts_move_set(uuid, bytea, uuid),
  transcripts_move_save(integer, bigint, integer), transcripts_move_finish() from public;
grant execute on function transcripts_move_claim(), transcripts_move_set(uuid, bytea, uuid),
  transcripts_move_save(integer, bigint, integer), transcripts_move_finish() to onebrain_worker;

-- The operator's three, run as the database's owner; no app role may call them:
--   select transcripts_move_start();          -- start; a pass that finished starts again at zero
--   select transcripts_move_stop();           -- stops after the batch it is on (a few seconds)
--   select * from transcripts_move_status();  -- counts, and what is left (reads every session)
-- On a server with its own Postgres, as the database's superuser. On a database service,
-- connected as the admin the migrate step uses, after `set role onebrain_owner`.
create or replace function transcripts_move_start() returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  insert into transcripts_move_state (only_row) values (true) on conflict (only_row) do nothing;
  update transcripts_move_state s
     set rows_moved = 0, bytes_moved = 0, rows_skipped = 0, started_at = null, finished_at = null
   where s.finished_at is not null;
  update transcripts_move_state s set enabled = true, updated_at = now();
end $$;
revoke execute on function transcripts_move_start() from public;

create or replace function transcripts_move_stop() returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update transcripts_move_state s set enabled = false, updated_at = now()
$$;
revoke execute on function transcripts_move_stop() from public;

-- Where the job is: this pass's counts, and what is left (sessions with a body in content_enc in
-- workspaces whose key is active). Before the first start: off, nothing done, and what is left.
create or replace function transcripts_move_status()
returns table (enabled boolean, rows_moved bigint, bytes_moved bigint, rows_skipped bigint,
               rows_left bigint, bytes_left bigint, started_at timestamptz,
               finished_at timestamptz, updated_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  with left_rows as (
    select count(*) as n, coalesce(sum(octet_length(s.content_enc)), 0) as bytes
      from source_items s
      join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
     where s.kind = 'session' and s.content_enc is not null and s.content_removed_at is null
  )
  select coalesce(m.enabled, false), coalesce(m.rows_moved, 0), coalesce(m.bytes_moved, 0),
         coalesce(m.rows_skipped, 0), l.n, l.bytes, m.started_at, m.finished_at, m.updated_at
    from left_rows l
    left join transcripts_move_state m on true
$$;
revoke execute on function transcripts_move_status() from public;
