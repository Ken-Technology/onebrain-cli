-- S-tier task 200 (DEV-17384, D39): a restore of a memory the dream time step rewrote retires the
-- rewrite (restoreMemory, packages/domain/src/memories/restore.ts), so only the memory is live. That
-- retirement runs as the person or the agent who restored, and is no forget: nobody said the
-- rewrite's words were wrong, only that the memory stands. restoreMemory sets app.undo_rewrite for
-- that one statement, and keep_forgotten_vector keeps nothing while it is set: a forget kept there
-- would refuse the same words to every later save and to the time step's next rewrite of a memory
-- an agent restored (task 123).
--
-- Replaces 220-stier-forget-sticks.sql's keep_forgotten_vector, which this file sorts after: its
-- rule word for word, plus that setting. Safe to run again.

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
  -- A rewrite a restore undid (task 200): no forget.
  if coalesce(current_setting('app.undo_rewrite', true), '') = 'on' then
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
