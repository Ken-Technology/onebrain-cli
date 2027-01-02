-- The words half of search reads chunks through their GIN index (task 24b, docs/performance.md).
-- Safe to run again.
--
-- chunks_search_idx (GIN on chunks.search) was never used by a search: under row-level security
-- Postgres runs a condition of the query only after the policy's, unless the condition's operator
-- is leakproof, and `@@` is not. So the policy's workspace condition picked the rows, and every
-- chunk of the workspace the caller could read was matched against the query one by one: 200 ms
-- for 34,000 chunks, 2 s for 199,000 (32-access-fast.sql).
--
-- chunks_matching gives the ids of the current workspace's chunks that match a query, read through
-- the index. It decides nothing about access and returns no content: the search joins the ids
-- back to chunks as the caller, where chunks_app keeps what the caller may read, exactly as
-- before. An id that is not the caller's to read goes no further than that join.
--
-- Search calls the form in 304-search-words-ranked.sql since DEV-16063, and this one is dropped again
-- by 373-access-definers.sql, in the same run.
create or replace function chunks_matching(p_query tsquery) returns setof uuid
language sql stable security definer set search_path = public, pg_temp
rows 1000 as $$
  select c.id from chunks c
   where c.workspace_id = app_workspace_id() and c.search @@ p_query
$$;

revoke execute on function chunks_matching(tsquery) from public;
grant execute on function chunks_matching(tsquery) to onebrain_app;
