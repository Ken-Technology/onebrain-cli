-- Task 19 (cloud, DEV-20381): what the nightly transcripts sweep asks the database. Two functions
-- and their grants; no table, column, index, policy or trigger. Safe to run again.
--
-- A session's body may live in the transcripts area of the file store, under the key
-- '<workspace id>/<content_blob>' (source_items.content_blob). Deleting a source, purging a
-- deleted folder and deleting a workspace delete rows only; the transcript-expire job and an
-- erasure clear or replace content_blob and delete the old object after their commit, and a crash
-- in between, a failed capture or the move job's rollback leave an object no row names. The daily
-- transcripts-sweep job (sweepTranscripts, packages/domain/src/transcripts/sweep.ts) lists the
-- area and deletes every object older than 24 hours that no row names, when its guard lets it.
--
-- transcripts_blobs(workspace): the content_blob of every session of that workspace that names an
--   object. Called by the sweep as onebrain_worker once per workspace a night, outside any
--   workspace transaction: a definer function, as originals_known is (105-originals-sweep.sql),
--   because the question crosses workspaces and a deleted workspace has no row left to open a
--   transaction for. One range scan of the (workspace_id, kind) prefix of
--   source_items_hash_unique; content_blob has no index. Returns blob ids and nothing else.
-- transcripts_exist(): whether any row names an object at all: the sweep's guard against an empty
--   or wrong database, asked only when there are orphans and no workspace the sweep read had a
--   blob. One boolean.
create or replace function transcripts_blobs(p_workspace uuid) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select s.content_blob from source_items s
   where s.workspace_id = p_workspace and s.kind = 'session' and s.content_blob is not null
$$;

create or replace function transcripts_exist() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from source_items s where s.content_blob is not null)
$$;

revoke execute on function transcripts_blobs(uuid), transcripts_exist() from public;
grant execute on function transcripts_blobs(uuid), transcripts_exist() to onebrain_worker;
