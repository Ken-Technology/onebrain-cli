-- Loop task 45: a person's forget outlives the memory's row. Deleting a source deletes every
-- extracted memory learned only from it, whatever its status (delete_source, 83-loop-orphans.sql),
-- so a memory a person forgot goes too, with its text. The vector its forget kept
-- (88-loop-forgotten.sql) must not go with it, or the next session that says the same thing would
-- teach it again. So each kept vector carries what merge reads of the memory, copied at the forget
-- (packages/domain/src/loop/forgotten.ts): its place (folder_node_id, owner_principal_id; nothing
-- moves a memory) and its dedupe key, which tells when a person saved the text again. Still no
-- text: the dedupe key is a keyed hash (packages/domain/src/memories/keys.ts). No foreign key ties
-- a vector to the memory's row any more, like loop_orphans; deleting the workspace and the
-- key-revoke purge (delete_loop_data, 76-loop-lifecycle.sql) still take the vectors.
--
-- 88 runs before this file in the same transaction (migrate.ts), so its trigger function and its
-- foreign key are never live. Safe to run again.

-- The alter table statements are guarded, like 85-improvement-edits.sql: run bare, each takes the
-- table's exclusive lock on every migrate, also when there is nothing to change (DEV-14240).
do $$
begin
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'forgotten_memories'
         and column_name in ('folder_node_id', 'owner_principal_id', 'dedupe_key')) < 3 then
    alter table forgotten_memories
      add column if not exists folder_node_id uuid,
      add column if not exists owner_principal_id uuid,
      add column if not exists dedupe_key text;
  end if;
end $$;

-- A vector kept before this file: its memory's row is there, as the foreign key held until now.
update forgotten_memories f
   set folder_node_id = m.folder_node_id, owner_principal_id = m.owner_principal_id,
       dedupe_key = m.dedupe_key
  from memories m
 where m.workspace_id = f.workspace_id and m.id = f.memory_id and f.dedupe_key is null;

do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'forgotten_memories'
                and column_name = 'dedupe_key' and is_nullable = 'YES') then
    alter table forgotten_memories alter column dedupe_key set not null;
  end if;
  if exists (select 1 from pg_constraint
              where conrelid = 'forgotten_memories'::regclass
                and conname = 'forgotten_memories_memory_fk') then
    alter table forgotten_memories drop constraint if exists forgotten_memories_memory_fk;
  end if;
end $$;

-- Replaces 88's keep_forgotten_vector: its rule word for word, plus the three columns.
create or replace function keep_forgotten_vector() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (
    select 1 from principals p where p.id = app_principal_id() and p.kind = 'user'
  ) then
    return null;
  end if;
  insert into forgotten_memories
    (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key)
  select e.workspace_id, new.id, e.model_id, e.embedding, new.folder_node_id,
         new.owner_principal_id, new.dedupe_key
    from chunks c
    join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
   where c.workspace_id = new.workspace_id and c.owner_kind = 'memory' and c.owner_id = new.id
     and e.embedding is not null
  on conflict (memory_id, model_id) do nothing;
  return null;
end $$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function keep_forgotten_vector() from public;
