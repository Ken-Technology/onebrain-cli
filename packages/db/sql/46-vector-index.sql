-- The HNSW index the search's vector query reads (nearestQuery in packages/domain/src/search/query.ts)
-- until the vectors are in lists, which the server makes by itself from 20,000 of them on
-- (chunk_embeddings_embedding_lists_idx, deploy/selfhost/onebrain-search-index), and from 2 million on in
-- lists of memories and lists of files, after which that script takes the first away (DEV-35179). Once the
-- lists of everything, or both of the others, are there and valid nothing reads this one, so it is not made
-- here, and migrate.ts drops the one there is (dropGraph, DEV-32571). README.md, "The nearest memory at
-- size", says how to go back to it.
-- One index for every workspace and every embedding model. Row-level security, the model filter and
-- the search filters drop rows after the index returns them; the query turns on pgvector's iterative
-- scan for its transaction, so the walk goes on until 50 rows pass. That needs pgvector 0.8.0 or later.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built concurrently
-- here, and "if not exists" makes every later run a no-op. The first build holds a SHARE lock on
-- chunk_embeddings: searches read on, chunk jobs wait. To build it on a large table, run this
-- first with the admin connection, then migrate:
--   create index concurrently if not exists chunk_embeddings_embedding_hnsw_idx on chunk_embeddings
--     using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

do $$
declare
  v text := (select extversion from pg_extension where extname = 'vector');
begin
  if v is null or string_to_array(v, '.')::int[] < array[0, 8, 0] then
    raise exception 'Search needs pgvector 0.8.0 or later (iterative index scans); this server has %',
      coalesce(v, 'no pgvector');
  end if;
end $$;

select onebrain_deploy.index($ddl$
create index if not exists chunk_embeddings_embedding_hnsw_idx on chunk_embeddings
  using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64)
$ddl$)
 where not exists (select from pg_index i
                    where i.indexrelid = to_regclass('public.chunk_embeddings_embedding_lists_idx')
                      and i.indisvalid)
   and (select count(*) from pg_index i
         where i.indexrelid in (to_regclass('public.chunk_embeddings_memory_lists_idx'),
                                to_regclass('public.chunk_embeddings_file_lists_idx'))
           and i.indisvalid) < 2;
