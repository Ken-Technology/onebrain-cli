-- Task 39: fill passes that cannot get stuck (packages/domain/src/embeddings/reembed.ts).
--
-- A chunk the endpoint refuses as an input (400, 413 or 422 for a request of that one text) gets
-- a chunk_embeddings row with a null embedding (drizzle/0002_embedding_refused.sql). It counts as
-- done for that model, here and in the fill's finder, so no pass tries it again and a re-embed can
-- end. A new model or a re-chunk (a new chunk id) tries again by itself. It is never a search
-- result: the HNSW index (46-vector-index.sql) holds no nulls, and the vector query's similarity
-- floor drops a null distance.
--
-- The fill leaves a chunk younger than two minutes to the chunk job that wrote it, which embeds it
-- right after its commit (FILL_SETTLE_MS in reembed.ts). As in 62-fill-embeddings.sql otherwise:
-- the created_at bound is one more index condition on chunks_fill_idx (workspace_id, created_at,
-- id), and `offset 0` keeps the not exists one lookup per chunk in chunk_embeddings_unique.
create or replace function fill_pending(local_model text)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select k.workspace_id
  from workspace_keys k
  left join embedding_settings s on s.workspace_id = k.workspace_id
  cross join lateral (
    select 1 from chunks c
    where c.workspace_id = k.workspace_id and c.created_at < now() - interval '2 minutes'
      and octet_length(c.text_enc) > 28
      and not exists (select 1 from chunk_embeddings e
                      where e.chunk_id = c.id and e.model_id = coalesce(s.model_id, local_model)
                      offset 0)
    order by c.created_at desc, c.id desc
    limit 1
  ) missing
  where k.state = 'active' and not coalesce(s.reindexing, false)
  order by k.workspace_id
$$;
revoke execute on function fill_pending(text) from public;
grant execute on function fill_pending(text) to onebrain_worker;
