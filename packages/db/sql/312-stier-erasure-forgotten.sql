-- S-tier task 164 (erasure-finds-every-copy, D28): an erasure that ends done leaves no copy of the
-- term, also in a forget whose memory's row is gone and in a quote a merge copies while it runs.
-- Safe to run again.
--
-- 1. forgotten_memories.text_enc: the forgotten memory's text, encrypted for the kept row itself
--    ('forgotten_memories.text_enc' and the row's id). A forget outlives its memory's row
--    (99-loop-forget-outlives-memory.sql), and with only a vector the erasure could not tell
--    whether a forget whose row is gone held the term. keep_forgotten_vector
--    (220-stier-forget-sticks.sql) inserts the rows in SQL, which cannot encrypt, so the forget
--    that fired it gives them the text in its own transaction (keepForgottenText,
--    packages/domain/src/memories/forget.ts) through forgotten_without_text and
--    set_forgotten_text. A row kept before this file has none. Like the table, the column is made
--    here, not in packages/db/src/schema.ts.
-- 2. The erasure (packages/domain/src/erasure/run.ts) reads the kept rows through
--    erasure_forgotten_page and erases them through erase_forgotten.
-- 3. The purge of a deleted folder takes the forgets kept in it, with their text.
-- 4. erase_lock_quoted: the quote pass locks the memories whose quotes it masks first.

-- Guarded, like 99-loop-forget-outlives-memory.sql: a bare alter table takes the table's exclusive
-- lock on every migrate (DEV-14240).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'forgotten_memories'
                    and column_name = 'text_enc') then
    alter table forgotten_memories add column if not exists text_enc bytea;
  end if;
end $$;

-- The kept rows of the forgotten memory p_memory that hold no text yet, by id: the ones its
-- forget's trigger just inserted, and any an earlier forget of the same memory kept before this
-- file. Only in a place the caller may write, as lift_forgotten (220-stier-forget-sticks.sql).
create or replace function forgotten_without_text(p_memory uuid) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select f.id from forgotten_memories f
   where f.workspace_id = app_workspace_id() and f.memory_id = p_memory and f.text_enc is null
     and case when f.folder_node_id is not null then can_write(f.folder_node_id)
              else f.owner_principal_id = app_acts_as() end
   order by f.id
$$;

-- Gives the kept row p_id its text, once: only a row that holds none, in a place the caller may
-- write.
create or replace function set_forgotten_text(p_id uuid, p_text bytea) returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update forgotten_memories f set text_enc = p_text
   where f.workspace_id = app_workspace_id() and f.id = p_id and f.text_enc is null
     and case when f.folder_node_id is not null then can_write(f.folder_node_id)
              else f.owner_principal_id = app_acts_as() end
$$;

revoke execute on function
  forgotten_without_text(uuid),
  set_forgotten_text(uuid, bytea) from public;
-- Core's forget, in the caller's own transaction (memories/forget.ts).
grant execute on function
  forgotten_without_text(uuid),
  set_forgotten_text(uuid, bytea) to onebrain_app;

-- The next p_limit rows the forgets of the erasure's workspace kept after p_after, by id: the
-- encrypted text each keeps (null for a row kept before this file), whether its memory's row is
-- still there (the memory pass tested that text), and whether it keeps a vector.
create or replace function erasure_forgotten_page(p_erasure uuid, p_after uuid, p_limit integer)
returns table (id uuid, text_enc bytea, memory_kept boolean, has_vector boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  return query
    select f.id, f.text_enc,
           exists (select 1 from memories m
                    where m.workspace_id = f.workspace_id and m.id = f.memory_id),
           f.embedding is not null
      from forgotten_memories f
     where f.workspace_id = app_workspace_id() and f.id > p_after
     order by f.id
     limit p_limit;
end $$;

-- Deletes the kept rows p_held, whose text the job found holding the term, as erase_memories
-- deletes those of a memory that holds it. Drops the vector of each kept row p_blind that holds no
-- text and whose memory's row is gone: nothing tells whether that vector came from the term, and
-- an admin asked for every copy of it to go. Its dedupe key, a keyed hash that holds no text,
-- stays, so its forget still refuses the same words (a forget of a memory with no vector keeps the
-- same, 220-stier-forget-sticks.sql). A row that got a text or whose memory came back meanwhile
-- keeps its vector. Answers how many rows it deleted or changed.
create or replace function erase_forgotten(p_erasure uuid, p_held uuid[], p_blind uuid[])
returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_deleted integer;
  v_blinded integer;
begin
  perform erasure_running(p_erasure);
  delete from forgotten_memories f where f.workspace_id = v_ws and f.id = any (p_held);
  get diagnostics v_deleted = row_count;
  update forgotten_memories f set embedding = null
   where f.workspace_id = v_ws and f.id = any (p_blind)
     and f.text_enc is null and f.embedding is not null
     and not exists (select 1 from memories m where m.workspace_id = v_ws and m.id = f.memory_id);
  get diagnostics v_blinded = row_count;
  return v_deleted + v_blinded;
end $$;

-- Locks, in id order, the memories that hold the quotes p_ids, before the quote pass masks them.
-- The dream merge (packages/domain/src/dream/steps/merge.ts, mergePair) locks both memories, then
-- reads the retired one's quotes and copies them to the other as new rows with random ids. With
-- this lock a merge that read a quote before its mask commits its copy first, so the pass that
-- masks the quote sees it below its cursor or the next pass finds it (run.ts, maskQuotes). The
-- other writers that lock several memories (the loop's and the dream's steps, delete_source,
-- settle_improvement) lock them in id order too, and none holds a quote's row while it waits for a
-- memory, so this lock adds no deadlock.
create or replace function erase_lock_quoted(p_erasure uuid, p_ids uuid[]) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  perform 1 from memories m
   where m.workspace_id = app_workspace_id()
     and m.id in (select q.memory_id from memory_evidence q
                   where q.workspace_id = app_workspace_id() and q.id = any (p_ids))
   order by m.id
   for update of m;
end $$;

revoke execute on function
  erasure_forgotten_page(uuid, uuid, integer),
  erase_forgotten(uuid, uuid[], uuid[]),
  erase_lock_quoted(uuid, uuid[]) from public;
grant execute on function
  erasure_forgotten_page(uuid, uuid, integer),
  erase_forgotten(uuid, uuid[], uuid[]),
  erase_lock_quoted(uuid, uuid[]) to onebrain_worker;

-- The purge of a deleted folder (purge_deleted, 104-deleted.sql) deletes every memory in it,
-- forgotten ones too, with their text. A forget kept there now keeps that text as well, and no
-- memory can be in the folder again, so it goes with the folder's node: one trigger a statement,
-- as 111-stier-lifecycle.sql's, for every way a node is deleted. It runs as the owner: the worker
-- that purges holds no privilege on forgotten_memories.
create or replace function forgotten_place_gone() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from forgotten_memories f using gone g
   where f.workspace_id = g.workspace_id and f.folder_node_id = g.id;
  return null;
end $$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function forgotten_place_gone() from public;

select onebrain_deploy.trigger('nodes', 'nodes_forgotten_gone', $ddl$
create trigger nodes_forgotten_gone after delete on nodes
  referencing old table as gone
  for each statement execute function forgotten_place_gone()
$ddl$);
