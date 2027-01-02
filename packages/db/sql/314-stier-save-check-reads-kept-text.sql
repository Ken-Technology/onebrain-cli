-- S-tier task 181 (D16): remember's forgotten check and an agent's restore (restatedForgets,
-- packages/domain/src/memories/forgotten-check.ts) read the text a forget kept
-- (forgotten_memories.text_enc, 312-stier-erasure-forgotten.sql) when the forgotten memory's row
-- is gone (a deleted source deletes it), and compare it by its facts, as the loop and the
-- embed-time check do (packages/domain/src/loop/forgotten.ts). Without it they blocked there by the
-- vector alone, at FORGOTTEN_VECTOR_ONLY. The API role keeps no privilege on forgotten_memories
-- (88-loop-forgotten.sql), so this definer function answers the encrypted kept text and nothing
-- else, never a vector. Safe to run again.
--
-- For the forgotten memories p_ids in exactly this place, whose rows are gone: one kept row each
-- that holds a text, its id (the text is encrypted for it) and that text. A row kept before
-- forgets kept their text has none and is left out, so its forget keeps the vector-only rule. Only
-- in a place the caller may check, as forgotten_match (220-stier-forget-sticks.sql).
create or replace function forgotten_kept_texts(p_folder uuid, p_owner uuid, p_ids uuid[])
returns table (memory_id uuid, id uuid, text_enc bytea)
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
    select distinct on (f.memory_id) f.memory_id, f.id, f.text_enc
      from forgotten_memories f
     where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
       and f.text_enc is not null
       and (case when p_folder is not null then f.folder_node_id = p_folder
                 else f.folder_node_id is null and f.owner_principal_id = p_owner end)
       and not exists (select 1 from memories m
                        where m.workspace_id = f.workspace_id and m.id = f.memory_id)
     order by f.memory_id, f.id;
end $$;

revoke execute on function forgotten_kept_texts(uuid, uuid, uuid[]) from public;
-- remember and restore, in the caller's own transaction.
grant execute on function forgotten_kept_texts(uuid, uuid, uuid[]) to onebrain_app;
