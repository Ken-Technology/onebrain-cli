-- An HNSW index over the vectors of file chunks alone (DEV-16065). The loop's target search
-- (targetsFor, packages/domain/src/loop/targets.ts) and the verifier's file passages (nearest,
-- packages/domain/src/verify/memory.ts) rank the file chunks nearest to one memory. Most rows of the
-- whole-table index (46-vector-index.sql) are memories, so the planner went around it: it read every
-- chunk of every current file version, probed nodes and chunk_embeddings_unique for each, read its
-- vector and sorted them all, 150 ms a call at 15k file chunks among a million vectors, many times
-- an hour. The two queries now walk this index, with the chunk's checks in a lateral subquery probed
-- once per walked row, and stop once 50 rows pass: 4 to 5 ms a call.
--
-- chunk_embeddings.file_chunk is true when the row's chunk belongs to a file version. The trigger
-- below sets it on every insert from the chunk itself, whatever the writer sent, so no write path
-- names it; a chunk's owner_kind never changes. The two queries keep every check they had (the
-- owner kind, the current version, not deleted): the column only decides which index they walk.
--
-- The column comes from this file, not from a Drizzle migration, so it can be added by hand before
-- the deploy: packages/db/src/schema.ts does not list it.
--
-- On a large table, run these first with the admin connection, then deploy. The update rewrites only
-- the file chunks' rows, about 40 s for 15k of them beside a whole-table index of a million rows, and stops no
-- other write; the index build reads the table, a few seconds, and holds no lock that stops writes:
--   alter table chunk_embeddings add column if not exists file_chunk boolean not null default false;
--   update chunk_embeddings e set file_chunk = true from chunks c
--    where c.id = e.chunk_id and c.owner_kind = 'file_version' and not e.file_chunk;
--   create index concurrently if not exists chunk_embeddings_file_hnsw_idx on chunk_embeddings
--     using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64) where file_chunk;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

-- Guarded, like 91-key-pause.sql: a bare "add column if not exists" takes the table's exclusive
-- lock on every migrate, also when there is nothing to add (DEV-14240).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'chunk_embeddings'
                    and column_name = 'file_chunk') then
    alter table chunk_embeddings add column if not exists file_chunk boolean not null default false;
  end if;
end $$;

-- A definer: the flag must not depend on which chunks the writing role's policies let it read. It
-- reads one chunk's owner kind by id, and the row's foreign key already holds that chunk.
create or replace function chunk_embeddings_file_chunk() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  new.file_chunk := exists (select 1 from chunks c
                             where c.id = new.chunk_id and c.owner_kind = 'file_version');
  return new;
end $$;
revoke execute on function chunk_embeddings_file_chunk() from public;

select onebrain_deploy.trigger('chunk_embeddings', 'chunk_embeddings_file_chunk', $ddl$
create trigger chunk_embeddings_file_chunk
  before insert or update of chunk_id, file_chunk on chunk_embeddings
  for each row execute function chunk_embeddings_file_chunk()
$ddl$);

-- The rows written before the trigger, on the run that makes it. The helpers make the trigger at the
-- end of the run, so the lock that making it takes is taken here first: a chunk job that inserts
-- while this deploy migrates either committed before it, and the update sees its row, or waits for
-- this transaction to end and goes through the trigger. A later run finds the trigger and skips
-- both, so it takes no lock a write waits for.
do $$
begin
  if not exists (select 1 from pg_trigger
                  where tgrelid = 'chunk_embeddings'::regclass
                    and tgname = 'chunk_embeddings_file_chunk') then
    lock table chunk_embeddings in share row exclusive mode;
    update chunk_embeddings e set file_chunk = true
      from chunks c
     where c.id = e.chunk_id and c.owner_kind = 'file_version' and not e.file_chunk;
  end if;
end $$;

select onebrain_deploy.index($ddl$
create index if not exists chunk_embeddings_file_hnsw_idx on chunk_embeddings
  using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64) where file_chunk
$ddl$);
