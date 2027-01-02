-- DEV-22262: forgotten_match (220-stier-forget-sticks.sql) without a join over every live memory.
-- remember, restore and a move of memories to a folder call it (moveMemories, packages/domain/src/
-- memories/move.ts, once for each stored vector of each memory it moves). 220's form checked
-- whether each forgotten memory's text was live again inside the CTE the other reads start from, so
-- every call joined every forget of the place to the workspace's live memories, however few of them
-- matched: in a folder with many forgets a move took over a second a memory, and a move of 200
-- over two minutes. Here only the forgets that already match, near the vector or with the
-- save's key, are checked. The answer is 220's, row for row. Safe to run again.
--
-- `here` stays materialized, as 220's (read twice) already was, so near orders the place's forgets
-- by their exact distance and never down forgotten_memories_embedding_hnsw_idx: that walk filters
-- after an approximate search and would miss forgets of this place (the loop walks it only in a
-- place of over FORGETS_READ_WHOLE forgets, packages/domain/src/loop/forgotten.ts). It keeps each
-- forget's distance instead of its 1024-number vector. p_vector is cast once, into v_vector: a plan
-- PL/pgSQL keeps would otherwise cast the text again for every forget.
--
-- Live again: a memory with the forget's dedupe key and no valid_to, an archived one only when it
-- is the forgotten memory itself (220's comment says why). That one condition is written as two
-- here, so each reads one index: memories_dedupe_idx, and the memory's own row. Under `not (...
-- or ...)` Postgres keeps them as checks of each row instead of an anti join, and `offset 0` keeps
-- each a lookup: without it Postgres may hash every live memory of the workspace for the check.
-- near sorts the forgets within p_min first, in a subquery Postgres does not flatten, and checks
-- them in that order, so the limit stops the lookups after p_limit forgets that are not live again;
-- keyed checks only the forgets that hold the key.
create or replace function forgotten_match(
  p_folder uuid, p_owner uuid, p_key text, p_model text, p_vector text, p_min double precision,
  p_limit integer
) returns table (memory_id uuid, similarity double precision, same_key boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_vector halfvec(1024);
begin
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner checks a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'checking a folder needs write access to it' using errcode = 'OB403';
  end if;
  v_vector := p_vector::halfvec(1024);
  return query
    with here as materialized (
      select f.id, f.memory_id, f.dedupe_key,
             case when v_vector is not null and f.model_id = p_model and f.embedding is not null
                  then f.embedding <=> v_vector end as distance
        from forgotten_memories f
       where f.workspace_id = app_workspace_id()
         and (case when p_folder is not null then f.folder_node_id = p_folder
                   else f.folder_node_id is null and f.owner_principal_id = p_owner end)
    ), near as (
      select s.memory_id, 1 - s.distance as similarity
        from (select h.id, h.memory_id, h.dedupe_key, h.distance
                from here h
               where h.distance <= 1 - p_min
               order by h.distance, h.id) s
       where not (exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.dedupe_key = s.dedupe_key
                       and l.valid_to is null and l.status <> 'archived'
                    offset 0)
                  or exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.id = s.memory_id
                       and l.dedupe_key = s.dedupe_key and l.valid_to is null
                    offset 0))
       order by s.distance, s.id
       limit p_limit
    ), keyed as (
      select distinct h.memory_id
        from here h
       where h.dedupe_key = p_key
         and not (exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.dedupe_key = h.dedupe_key
                       and l.valid_to is null and l.status <> 'archived'
                    offset 0)
                  or exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.id = h.memory_id
                       and l.dedupe_key = h.dedupe_key and l.valid_to is null
                    offset 0))
    )
    select coalesce(n.memory_id, k.memory_id), n.similarity, k.memory_id is not null
      from near n full join keyed k on k.memory_id = n.memory_id
     order by k.memory_id is not null desc, n.similarity desc nulls last;
end $$;

-- As 220: remember, in the caller's own transaction.
revoke execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer) from public;
grant execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer) to onebrain_app;
