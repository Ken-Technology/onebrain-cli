-- How many memories the caller's workspace holds, as the last ANALYZE of memories saw them
-- (DEV-19396). Safe to run again.
--
-- A memories-only vector search walks the one HNSW index over every workspace's vectors, files
-- and memories alike (nearest, packages/domain/src/search/query.ts), and drops what it does not
-- keep after the walk reads it. In a workspace of mostly files, or for a memory kind it holds few
-- of, the walk can stop at hnsw.max_scan_tuples (20,000) before it meets 50 of them. Then nearest
-- counts the workspace's memory vectors memory by memory, one past the walk's limit, and ranks them
-- exactly when there are no more. That count costs about 11 us a memory, 230 ms when it reaches
-- 20,001, so where the workspace holds more memories than that it would only learn what this
-- estimate already says: nearest skips it when the estimate is over the walk's limit, and the
-- walk's rows stand. It reads catalog rows, no table.
--
-- The workspace's share of ANALYZE's sample (most_common_vals of memories.workspace_id) times the
-- table's rows (pg_class.reltuples), as workspace_vectors_estimate() reads chunk_embeddings
-- (344-search-workspace-vectors.sql). Null when the table was never analyzed, or when the sample
-- held the workspace too rarely to list it: nearest then counts, which a workspace that rare can
-- afford. A memory has one chunk, so its vectors of one model are about its memories.
--
-- A definer: pg_stats hides a table's statistics from a role its row-level security applies to,
-- which is onebrain_app on memories. onebrain_owner bypasses it. The function gives one number,
-- about the caller's own workspace.
create or replace function workspace_memories_estimate() returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select (s.most_common_freqs[array_position(s.most_common_vals::text::uuid[], app_workspace_id())]
          * c.reltuples)::bigint
    from pg_class c
    join pg_stats s
      on s.schemaname = 'public' and s.tablename = 'memories' and s.attname = 'workspace_id'
     and not s.inherited
   where c.oid = 'public.memories'::regclass and c.reltuples > 0
$$;
revoke execute on function workspace_memories_estimate() from public;
grant execute on function workspace_memories_estimate() to onebrain_app;
