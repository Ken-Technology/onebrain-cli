-- S-tier task 127 (I5): a model switch keeps every forget. A kept vector carries the model that
-- made it, and remember's check and the loop's compare only vectors of the workspace's current
-- model (220-stier-forget-sticks.sql, packages/domain/src/loop/forgotten.ts). So the re-embed that
-- a model switch starts also embeds each forgotten memory again with the new model, from the
-- retired memory's text (reembedForgotten, packages/domain/src/embeddings/reembed.ts). The worker
-- runs it and holds no privilege on forgotten_memories (88-loop-forgotten.sql), so it reads and
-- writes through these. None answers a vector, nor takes a place or a key: the second only
-- replaces the vector of a row this workspace already keeps. Safe to run again.
--
-- Task 146: the 15-minute sweep catches up the forgets the re-embed never saw (catchUpForgotten in
-- reembed.ts): a workspace that switched models before task 127 shipped still kept only the
-- old model's vectors, and a forget that came before its memory's chunk job kept its dedupe key
-- alone (task 82). Both are listed here and get a vector of the workspace's current model.
--
-- Task 189: a forget whose memory's row is gone (a deleted source or the purge of a deleted folder
-- took it) is embedded again from the text it kept (forgotten_memories.text_enc,
-- 312-stier-erasure-forgotten.sql), so it still blocks other words for the fact after a switch.
-- Only one kept before forgets kept their text keeps its old vector alone.

-- The next p_limit forgotten memories of the transaction's workspace after p_after, by id, that
-- kept no row of p_model: a vector of another model, or the dedupe key alone (task 82, model ''),
-- with their encrypted text: the memory's row's (`kept` false, encrypted for the memory, `text_id`
-- its id), or once that row is gone the text a kept row holds (`kept` true, encrypted for that
-- kept row, `text_id` its id); null when neither is there (a forget kept before forgets kept their
-- text, whose memory's row is gone). The drop is for a database that ran this file when the
-- function answered only the memory's text: create or replace cannot change what it returns.
-- plpgsql, here and in forgotten_catch_up_pending below, so the body is checked when it runs:
-- forgotten_memories.text_enc comes from 312-stier-erasure-forgotten.sql, which sorts after this.
drop function if exists forgotten_to_reembed(text, uuid, integer);
create or replace function forgotten_to_reembed(p_model text, p_after uuid, p_limit integer)
returns table (memory_id uuid, text_enc bytea, kept boolean, text_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return query
    select f.memory_id, coalesce(m.text_enc, f.text_enc), m.id is null, coalesce(m.id, f.id)
      from (select distinct on (k.memory_id) k.memory_id, k.id, k.text_enc
              from forgotten_memories k
             where k.workspace_id = app_workspace_id() and k.model_id <> p_model
               and (p_after is null or k.memory_id > p_after)
               and not exists (
                 select 1 from forgotten_memories g
                  where g.workspace_id = k.workspace_id and g.memory_id = k.memory_id
                    and g.model_id = p_model)
             order by k.memory_id, k.text_enc is null, k.id) f
      left join memories m on m.workspace_id = app_workspace_id() and m.id = f.memory_id
     order by f.memory_id
     limit p_limit;
end $$;

-- Gives the forgotten memory p_memory's kept row of another model (a vector, or the dedupe key
-- alone) p_vector under p_model, in place, so the row keeps its forget's place, dedupe key and
-- time. An update, not a second row: a lift (lift_forgotten) or an erasure (erase_memories) that
-- deletes the row meanwhile deletes it whichever commits first, where a delete never sees a row
-- inserted after it started. A null p_vector (the endpoint refused the text) moves only a row with
-- no vector to p_model, still with none, so no later pass of p_model sends it again (task 146), as
-- a refused chunk's null row does (63-fill-skips.sql); a row with an old vector keeps it. Nothing
-- when the row is gone or the memory already has a row of p_model. True when it changed one.
create or replace function replace_forgotten_vector(p_memory uuid, p_model text, p_vector text)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_count integer;
begin
  update forgotten_memories f set model_id = p_model, embedding = p_vector::halfvec(1024)
   where f.id = (select k.id from forgotten_memories k
                  where k.workspace_id = app_workspace_id() and k.memory_id = p_memory
                    and k.model_id <> p_model and (p_vector is not null or k.embedding is null)
                  order by k.created_at desc, k.id
                  limit 1)
     and not exists (select 1 from forgotten_memories g
                      where g.workspace_id = f.workspace_id and g.memory_id = p_memory
                        and g.model_id = p_model);
  get diagnostics v_count = row_count;
  return v_count > 0;
end $$;

-- Task 146: the workspaces the sweep's catch-up visits. An active key, no re-embed running (the
-- re-embed embeds its forgotten memories itself, reembedWorkspace), and a forgotten memory with no
-- row of the workspace's model (the setting's, or `local_model` with no setting, as fill_pending
-- reads it) whose text is still there, in its memory's row or kept with it (task 189): one whose
-- text is gone never gets a vector, so it alone brings no visit. Ids only.
create or replace function forgotten_catch_up_pending(local_model text)
returns table (workspace_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return query
    select k.workspace_id
      from workspace_keys k
      left join embedding_settings s on s.workspace_id = k.workspace_id
     where k.state = 'active' and not coalesce(s.reindexing, false)
       and exists (
         select 1 from forgotten_memories f
          where f.workspace_id = k.workspace_id
            and f.model_id <> coalesce(s.model_id, local_model)
            and (f.text_enc is not null or exists (
                   select 1 from memories m
                    where m.workspace_id = f.workspace_id and m.id = f.memory_id))
            and not exists (
              select 1 from forgotten_memories g
               where g.memory_id = f.memory_id
                 and g.model_id = coalesce(s.model_id, local_model)))
     order by k.workspace_id;
end $$;

revoke execute on function
  forgotten_to_reembed(text, uuid, integer),
  replace_forgotten_vector(uuid, text, text),
  forgotten_catch_up_pending(text) from public;
grant execute on function
  forgotten_to_reembed(text, uuid, integer),
  replace_forgotten_vector(uuid, text, text),
  forgotten_catch_up_pending(text) to onebrain_worker;
