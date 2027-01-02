-- S-tier task 20 (D16): a forget sticks.
--
-- 1. keep_forgotten_vector() keeps the vector for an agent's forget too, not only a person's:
--    an agent's forget blocks relearning as well. The loop's own retirements run as
--    the workspace's one-brain agent (loop_agent_id(), 72-loop-agent.sql) and still keep nothing:
--    a corrects, the orphan sweep and the dream pass are not forgets.
-- 2. The trigger memories_keep_forgotten also fires when an archived memory is retired: forget
--    may retire an archived memory (memories/forget.ts), and 88's trigger kept nothing for it.
-- 3. forgotten_match() and lift_forgotten() give remember (packages/domain/src/memories/
--    forgotten-check.ts) its check and a person's save its lift. The API role keeps no privilege on
--    forgotten_memories (88-loop-forgotten.sql); these answer ids, similarities and a count, never
--    a vector.
-- 4. Task 82: a forget of a memory with no vector (its chunk job has not run, or the embedder gave
--    none) keeps its dedupe key alone, with no embedding and model_id '', and both checks match a
--    save's dedupe key as well as its vector. forgotten_match answers the nearest few; remember
--    and the loop read their texts and block only a statement with the same facts (sameFacts), and
--    a person's save lifts exactly those by id. Task 119 dropped the signatures before task 82,
--    which it kept for the image before it.
--
-- Replaces 99-loop-forget-outlives-memory.sql's function and 88-loop-forgotten.sql's trigger
-- statement, which this file sorts after. Safe to run again.

-- Guarded, like 99-loop-forget-outlives-memory.sql: a bare alter table takes the table's exclusive
-- lock on every migrate (DEV-14240).
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'forgotten_memories'
                and column_name = 'embedding' and is_nullable = 'NO') then
    alter table forgotten_memories alter column embedding drop not null;
  end if;
end $$;

create or replace function keep_forgotten_vector() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_principal uuid := app_principal_id();
begin
  -- A worker job or the owner sets no principal: nothing is kept. Checked first, so
  -- loop_agent_id(), which needs app.workspace_id, runs only inside a principal's transaction.
  if v_principal is null or not exists (
    select 1 from principals p where p.id = v_principal and p.kind in ('user', 'agent')
  ) then
    return null;
  end if;
  if v_principal = loop_agent_id() then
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
  -- No vector to keep: the dedupe key alone, so the same words are still refused (task 82).
  if not exists (select 1 from forgotten_memories f where f.memory_id = new.id) then
    insert into forgotten_memories
      (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key)
    values (new.workspace_id, new.id, '', null, new.folder_node_id, new.owner_principal_id,
            new.dedupe_key)
    on conflict (memory_id, model_id) do nothing;
  end if;
  return null;
end $$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function keep_forgotten_vector() from public;

-- 88's statement with 'archived' added. The last statement for this name wins (00-deploy-helpers.sql).
select onebrain_deploy.trigger('memories', 'memories_keep_forgotten', $ddl$
create trigger memories_keep_forgotten after update of status on memories
  for each row when (old.status in ('unreviewed', 'accepted', 'archived') and new.status = 'retired')
  execute function keep_forgotten_vector()
$ddl$);

-- Task 119: no image since task 82 calls the 5-argument forms it kept for older ones.
drop function if exists forgotten_match(uuid, uuid, text, text, double precision);
drop function if exists lift_forgotten(uuid, uuid, text, text, double precision);

-- remember's check: the forgotten memories in exactly this place (a folder; or no folder and one
-- owner) whose text is not live again there (a memory with its dedupe key and no valid_to, as
-- loop/forgotten.ts reads it; an archived one only when it is the forgotten memory itself, restored
-- and then archived: an archived copy holds no key, as memories_dedupe_idx and findLive leave it
-- out, so it never cancels a later forget, task 140): every one with the save's dedupe key p_key
-- (same_key), and the p_limit whose kept vector under p_model is nearest p_vector at cosine
-- similarity p_min or more (none when p_vector is null). The key matches first, then the nearest.
-- Only a place the caller may write: a direct call cannot probe a folder it cannot write or another
-- person's private place. Restore runs it too, for a caller outside the web app (restore.ts).
create or replace function forgotten_match(
  p_folder uuid, p_owner uuid, p_key text, p_model text, p_vector text, p_min double precision,
  p_limit integer
) returns table (memory_id uuid, similarity double precision, same_key boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner checks a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'checking a folder needs write access to it' using errcode = 'OB403';
  end if;
  return query
    with here as (
      select f.id, f.memory_id, f.dedupe_key, f.model_id, f.embedding
        from forgotten_memories f
       where f.workspace_id = app_workspace_id()
         and (case when p_folder is not null then f.folder_node_id = p_folder
                   else f.folder_node_id is null and f.owner_principal_id = p_owner end)
         and not exists (
           select 1 from memories l
            where l.workspace_id = f.workspace_id and l.dedupe_key = f.dedupe_key
              and l.valid_to is null and (l.status <> 'archived' or l.id = f.memory_id))
    ), near as (
      select h.memory_id, 1 - (h.embedding <=> p_vector::halfvec(1024)) as similarity
        from here h
       where p_vector is not null and h.model_id = p_model and h.embedding is not null
         and h.embedding <=> p_vector::halfvec(1024) <= 1 - p_min
       order by h.embedding <=> p_vector::halfvec(1024), h.id
       limit p_limit
    ), keyed as (
      select distinct h.memory_id from here h where h.dedupe_key = p_key
    )
    select coalesce(n.memory_id, k.memory_id), n.similarity, k.memory_id is not null
      from near n full join keyed k on k.memory_id = n.memory_id
     order by k.memory_id is not null desc, n.similarity desc nulls last;
end $$;

-- A person's own save of the statement lifts the block (D16): deletes every row kept for the
-- forgotten memories p_ids in this place, the ones remember found the save restates
-- (forgotten-check.ts), so neither remember nor the loop counts them again. A person only: an
-- agent's save never lifts a forget. Answers how many rows it deleted.
create or replace function lift_forgotten(p_folder uuid, p_owner uuid, p_ids uuid[])
returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_count integer;
begin
  if not exists (
    select 1 from principals p where p.id = app_principal_id() and p.kind = 'user'
  ) then
    raise exception 'only a person lifts a forget' using errcode = 'OB403';
  end if;
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner lifts a forget in a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'lifting a forget needs write access to the folder' using errcode = 'OB403';
  end if;
  with gone as (
    delete from forgotten_memories f
     where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
       and (case when p_folder is not null then f.folder_node_id = p_folder
                 else f.folder_node_id is null and f.owner_principal_id = p_owner end)
    returning 1
  )
  select count(*)::integer into v_count from gone;
  return v_count;
end $$;

revoke execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer),
  lift_forgotten(uuid, uuid, uuid[]) from public;
-- remember, in the caller's own transaction. The loop reads the table itself (88-).
grant execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer),
  lift_forgotten(uuid, uuid, uuid[]) to onebrain_app;
