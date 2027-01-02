-- How many vectors the caller's workspace holds, as the last ANALYZE of chunk_embeddings saw them
-- (DEV-19177). Safe to run again.
--
-- A vector search that no filter narrows walks the one HNSW index over every workspace's vectors
-- (nearest, packages/domain/src/search/query.ts), and row-level security drops the other workspaces'
-- rows after the walk reads them. The walk stops after hnsw.max_scan_tuples (20,000) rows, so a
-- workspace that holds a small share of the table meets few of its own: among a million, fewer
-- than 50 for a workspace of under about 2,500. So nearest counts such a search's vectors as the
-- caller, no further than one past the walk's limit, and ranks them exactly when there are no more.
-- In a workspace that holds most of the table that count reads 20,001 rows on every search, the
-- prompt hook's included, for nothing: it always passes the limit. On a test table of 1,250,000 vectors
-- it took 15 ms with the request's readable set kept, 40 ms without. This estimate, about 1 ms, lets
-- nearest skip the count when the workspace holds more than twice the limit. It reads catalog rows,
-- no table.
--
-- The workspace's share of ANALYZE's sample (most_common_vals of chunk_embeddings.workspace_id) times
-- the table's rows (pg_class.reltuples). Null when the table was never analyzed, or when the sample
-- held the workspace too rarely to list it: nearest then counts, so a missing or low estimate only
-- costs a count. A high one skips a count the workspace needed only if it fell from over twice the
-- limit to the few thousand vectors where the walk comes back short, more than 36,000 deletes, with
-- no ANALYZE since: a server with a large table had better analyze again after 2% of it changes,
-- 20,000 rows at a million. The margin also covers the sample's error, a few percent at that size.
--
-- A definer: pg_stats hides a table's statistics from a role its row-level security applies to,
-- which is onebrain_app on chunk_embeddings. onebrain_owner bypasses it. The function gives one
-- number, about the caller's own workspace.
create or replace function workspace_vectors_estimate() returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select (s.most_common_freqs[array_position(s.most_common_vals::text::uuid[], app_workspace_id())]
          * c.reltuples)::bigint
    from pg_class c
    join pg_stats s
      on s.schemaname = 'public' and s.tablename = 'chunk_embeddings' and s.attname = 'workspace_id'
     and not s.inherited
   where c.oid = 'public.chunk_embeddings'::regclass and c.reltuples > 0
$$;
revoke execute on function workspace_vectors_estimate() from public;
grant execute on function workspace_vectors_estimate() to onebrain_app;
