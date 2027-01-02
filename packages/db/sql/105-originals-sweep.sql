-- Web wiring, Stage 3 (web 68): what the originals sweep and the workspace quota ask the database.
-- Six functions and their grants; no table, column, index, policy or trigger. Safe to run again.
--
-- The bytes of an uploaded original live outside the database, in the originals directory, under
-- the key in file_blobs.store_key ('<workspace id>/<blob id>'). A file_blobs row goes by cascade
-- when its node is purged 30 days after its delete (purge_deleted, 104-deleted.sql) or its
-- workspace is deleted (delete_workspace, 41-lifecycle.sql); the bytes stay behind. The daily
-- originals-sweep job (sweepOriginals, packages/domain/src/originals/sweep.ts) lists the directory
-- and deletes every stored value no row points at any more, when its guard lets it (sweep.ts).
--
-- originals_known(keys): which of these store keys a file_blobs row still points at, in any
--   workspace. Called by the sweep as onebrain_worker, outside any workspace transaction. A
--   definer function because it crosses workspaces on purpose: the worker's policy on file_blobs
--   (103-stage3-tables.sql) shows it the rows of one workspace at a time, and the bytes of a
--   deleted workspace have no workspace row left to open a transaction for. It returns keys the
--   caller already holds and nothing else.
-- originals_exist(): whether file_blobs holds any row at all, in any workspace. The sweep's guard
--   against an empty or wrong database: with no row anywhere, every stored original would look
--   like an orphan. A definer function for the same reason: the worker cannot ask this itself.
--   One boolean.
-- originals_board_save_goes(node, version, at): the board rule, in one place. Whether the board
--   save (node, version), written at `at`, goes: when a newer save of the same board, itself
--   written at least a minute ago, was written in the same clock minute (UTC); or, once the save
--   is older than an hour, in the same clock hour (UTC); or, once it is older than 7 days, at any
--   time. So a board keeps the newest save of each minute for an hour, of each clock hour for 7
--   days, and its newest after that, and a save stays until the save that replaces it is a minute
--   old: a reader who read it as the board's current version (getOriginal, or the web app's
--   board, which asks for the version it opened) still finds its bytes. Stable, never volatile:
--   inside a delete it reads the rows as they were when the delete started, so of three saves in
--   one minute, the newest written over a minute ago, the two older go and the newest stays.
--   Called only by originals_prune_boards and originals_prune_board, as their owner: no role is
--   granted it.
-- originals_prune_boards(): a board's history, every night. Of the file_blobs rows of a board
--   (application/vnd.onebrain.board+json), in every workspace, it deletes those the board rule
--   lets go (originals_board_save_goes: a board keeps the newest save of each minute for an hour,
--   of each clock hour (UTC) for 7 days, and its newest after that) and answers how many rows went
--   and the store keys no row points at any more. A board saves itself 3 s after each change, each
--   save a new original, and a save already lets go of its own board's older saves
--   (originals_prune_board); this catches what no later save came to thin. The cost: a version
--   whose save went answers, for its original, the newest save kept before it (getOriginal reads
--   the newest row at or before a version), or "This file has no original" when none is older,
--   and a restore of one is refused (packages/domain/src/files/restore.ts). The newest row of a
--   file always stays, whatever its age, and so does every row of any other type. Called by the
--   sweep as onebrain_worker, which then deletes the keys it answers; a definer function for the
--   reason originals_known is one. The minute, the hour and the 7 days are fixed here, not the
--   caller's to choose.
--   The files' rows are locked first, lowest id first, as a text restore and an upload lock
--   theirs: a restore that copies an old row's key commits before this reads the rows, or waits
--   and finds that row gone. So a key it answers is one no row can come to point at again.
-- originals_prune_board(node): one board's saves the rule lets go (originals_board_save_goes), at
--   a save of that board, and the store keys no row points at any more. Called by putOriginal
--   (packages/domain/src/originals/put.ts) as onebrain_app inside the saving caller's transaction,
--   which holds the node's lock already; the caller deletes the keys it answers after the commit.
--   Only a node of the transaction's own workspace: any other answers nothing, and with no
--   workspace set app_workspace_id() refuses. A definer function because the API role may not
--   delete file_blobs rows (103-stage3-tables.sql).
-- workspace_original_bytes(): the bytes of originals the transaction's workspace holds on disk,
--   for the quota of an upload (workspaceOriginalBytes, packages/domain/src/originals/blobs.ts).
--   Called as onebrain_app inside the caller's transaction. A definer function because row-level
--   security shows a caller only the file_blobs rows of nodes it can read, and hides the rows of
--   a deleted file whose bytes stay on disk for 30 more days: summed as the caller, the quota
--   would undercount. A row a text restore copied shares its store_key with the first row, so
--   each key counts once. It takes no argument (the workspace is the transaction's own,
--   app_workspace_id()) and returns one number.

-- Which of these store keys a file_blobs row still points at, in any workspace.
create or replace function originals_known(p_keys text[]) returns setof text
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct b.store_key from file_blobs b where b.store_key = any (p_keys)
$$;

-- Whether any file_blobs row exists at all, in any workspace: the sweep's guard against an
-- empty or wrong database.
create or replace function originals_exist() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from file_blobs)
$$;

-- The board rule, in one place: whether the board save (p_node, p_version), written at p_at,
-- goes. It goes when a newer save of the same board, itself written at least a minute ago, was
-- written in the same clock minute (UTC); or, once p_at is older than an hour, in the same clock
-- hour (UTC); or, once p_at is older than 7 days, at any time. So a board keeps the newest save of
-- each minute for an hour, of each clock hour for 7 days, and its newest after that, and a save
-- stays until the save that replaces it is a minute old: a reader who read it as the board's
-- current version still finds its bytes (packages/domain/src/originals/get.ts). now() is the
-- transaction's start, so the save being written never lets anything go itself. Stable, never
-- volatile: inside a delete it must read the rows as they were when the delete started, so of
-- three saves in one minute, the newest written over a minute ago, the two older go and the newest
-- stays. Called only by originals_prune_boards and originals_prune_board, as their owner.
create or replace function originals_board_save_goes(p_node uuid, p_version integer, p_at timestamptz)
returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (
    select 1 from file_blobs l
     where l.node_id = p_node and l.version > p_version
       and l.created_at < now() - interval '1 minute'
       and (p_at < now() - interval '7 days'
            or (p_at < now() - interval '1 hour'
                and date_trunc('hour', l.created_at, 'UTC') = date_trunc('hour', p_at, 'UTC'))
            or date_trunc('minute', l.created_at, 'UTC') = date_trunc('minute', p_at, 'UTC')))
$$;

-- Every board's saves the rule lets go (originals_board_save_goes), in every workspace: the nightly sweep.
create or replace function originals_prune_boards()
returns table (pruned integer, freed text[])
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_board constant text := 'application/vnd.onebrain.board+json';
  v_nodes uuid[];
  v_keys text[];
begin
  pruned := 0;
  freed := '{}'::text[];
  select coalesce(array_agg(distinct b.node_id), '{}'::uuid[]) into v_nodes
    from file_blobs b
   where b.media_type = v_board and originals_board_save_goes(b.node_id, b.version, b.created_at);
  if cardinality(v_nodes) = 0 then
    return next;
    return;
  end if;
  perform 1 from nodes n where n.id = any (v_nodes) order by n.id for update;
  -- Read again under the locks: an upload or a restore may have added a newer row meanwhile. One
  -- statement sees the rows as they were when it started: of three rows in one hour, the two older
  -- go and the newest stays.
  with gone as (
    delete from file_blobs b
     where b.node_id = any (v_nodes) and b.media_type = v_board
       and originals_board_save_goes(b.node_id, b.version, b.created_at)
    returning b.store_key)
  select count(*)::int, coalesce(array_agg(distinct g.store_key), '{}'::text[])
    into pruned, v_keys
    from gone g;
  -- A row a text restore copied may still point at a key that went with an older row.
  select coalesce(array_agg(k.key), '{}'::text[]) into freed
    from unnest(v_keys) as k(key)
   where not exists (select 1 from file_blobs b where b.store_key = k.key);
  return next;
end $$;

-- One board's saves the rule lets go (originals_board_save_goes), at a save of that board: called
-- by putOriginal (packages/domain/src/originals/put.ts) as onebrain_app inside the saving caller's
-- transaction, which holds the node's lock already. Only a node of the transaction's own workspace:
-- any other answers nothing, and with no workspace set app_workspace_id() refuses. A definer
-- function because the API role may not delete file_blobs rows (103-stage3-tables.sql).
create or replace function originals_prune_board(p_node uuid)
returns table (pruned integer, freed text[])
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  -- Read first, so a call with no workspace set refuses even for a node that does not exist.
  v_ws uuid := app_workspace_id();
  v_keys text[];
begin
  pruned := 0;
  freed := '{}'::text[];
  perform 1 from nodes n where n.id = p_node and n.workspace_id = v_ws for update;
  if not found then
    return next;
    return;
  end if;
  with gone as (
    delete from file_blobs b
     where b.node_id = p_node and b.media_type = 'application/vnd.onebrain.board+json'
       and originals_board_save_goes(b.node_id, b.version, b.created_at)
    returning b.store_key)
  select count(*)::int, coalesce(array_agg(distinct g.store_key), '{}'::text[])
    into pruned, v_keys
    from gone g;
  -- A row a text restore copied may still point at a key that went with an older row.
  select coalesce(array_agg(k.key), '{}'::text[]) into freed
    from unnest(v_keys) as k(key)
   where not exists (select 1 from file_blobs b where b.store_key = k.key);
  return next;
end $$;

-- Bytes of originals the current workspace holds on disk: each stored value once.
create or replace function workspace_original_bytes() returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(one.size_bytes), 0)::bigint
    from (select distinct on (b.store_key) b.size_bytes
            from file_blobs b
           where b.workspace_id = (select app_workspace_id())
           order by b.store_key) one
$$;

revoke execute on function originals_known(text[]), originals_exist(), originals_prune_boards(),
  originals_prune_board(uuid), originals_board_save_goes(uuid, integer, timestamptz),
  workspace_original_bytes() from public;
grant execute on function originals_known(text[]), originals_exist(), originals_prune_boards()
  to onebrain_worker;
grant execute on function workspace_original_bytes(), originals_prune_board(uuid) to onebrain_app;
