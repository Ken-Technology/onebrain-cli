-- DEV-20542: what a move of memories to another folder needs from the database beyond the update
-- of memories itself (moveMemories, packages/domain/src/memories/move.ts). The API role may only
-- read chunks, chunk_embeddings and memory_targets, so the two functions here are the one way a
-- move touches them. Safe to run again.

-- 1. A move that finds the same text live in the destination merges into it: the moved memory is
--    retired and the one already there keeps its evidence, as the dream pass merges two
--    (dream/steps/merge.ts). That retirement runs as the person or the agent who moved, and is no
--    forget: nobody said the words were wrong, they are still live in the destination.
--    moveMemories sets app.move_merge for that one statement, and keep_forgotten_vector keeps
--    nothing while it is set: a forget kept in the folder the memory left would refuse the same
--    words to every later save there.
--
--    Replaces 318-stier-rewrite-undone.sql's keep_forgotten_vector, which this file sorts after:
--    its rule word for word, plus that setting.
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
  -- A memory a move merged into the one already in its destination (DEV-20542): no forget.
  if coalesce(current_setting('app.move_merge', true), '') = 'on' then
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

-- 2. After a move's update of memories, in the same transaction: the search rows of the moved
--    memories p_ids follow them, so who finds a memory is who reads its new folder.
--    - Each memory's chunks and their vectors take the memory's folder (and no private owner): the
--      policies on chunks and chunk_embeddings read these two columns. The vector itself stays: a
--      memory is embedded bare, with no folder in it, so nothing is embedded again.
--    - A chunk named in p_chunks takes the full-text document given beside it in p_documents (its
--      text under the new folder's words, chunks/context.ts), as the context backfill rewrites one
--      in place. A blank marker chunk keeps its empty document.
--    - The memory's waiting memory_targets rows go, and a memory that had one is marked not looked
--      at (targeted_at null), so the loop's target search picks targets for it again where it is
--      now. Considered and cited rows stay: those are things that happened.
--    Only memories of this workspace that sit in a folder the caller may write are touched: after
--    a move that is the destination, and a direct call can do no more than put the search rows
--    where the memory already is.
--
--    Locks, in the order the chunk job takes them (chunks/index-owner.ts): each memory's advisory
--    lock, in id order, then its chunks. The chunks are locked for update, not just updated: the
--    chunk job and the fill pass lock a chunk for share before they write its vector
--    (writeVectors, fillEmbeddings), so one that runs meanwhile waits and then writes the vector
--    for the new folder, or wrote it first and is updated here.
--
--    Answers the memories whose chunks are not all as the move left them: one with no chunk yet,
--    or with a chunk holding text that p_chunks did not name (the chunk job wrote it meanwhile,
--    under the old folder's words). The caller queues a chunk job for those.
create or replace function memories_moved(p_ids uuid[], p_chunks uuid[], p_documents text[])
returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := app_workspace_id();
  v_ids uuid[];
  v_id uuid;
begin
  if v_workspace is null then
    raise exception 'no workspace' using errcode = 'OB403';
  end if;
  if coalesce(cardinality(p_chunks), 0) <> coalesce(cardinality(p_documents), 0) then
    raise exception 'one document for each chunk' using errcode = '22023';
  end if;
  select coalesce(array_agg(m.id order by m.id), '{}'::uuid[]) into v_ids
    from memories m
   where m.workspace_id = v_workspace and m.id = any (p_ids)
     and m.folder_node_id is not null and can_write(m.folder_node_id);

  foreach v_id in array v_ids loop
    perform pg_advisory_xact_lock(hashtextextended(v_id::text, 0));
  end loop;
  perform 1 from chunks c
    where c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = any (v_ids)
    order by c.id
    for update;

  update chunks c
     set node_id = m.folder_node_id,
         owner_principal_id = null,
         search = coalesce(
           (select to_tsvector('english', d.document)
              from unnest(p_chunks, p_documents) as d(chunk_id, document)
             where d.chunk_id = c.id and d.document is not null and octet_length(c.text_enc) > 31
             limit 1),
           c.search)
    from memories m
   where c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = m.id
     and m.workspace_id = v_workspace and m.id = any (v_ids);

  update chunk_embeddings e
     set node_id = c.node_id, owner_principal_id = c.owner_principal_id
    from chunks c
   where e.workspace_id = v_workspace and e.chunk_id = c.id
     and c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = any (v_ids)
     and (e.node_id is distinct from c.node_id
          or e.owner_principal_id is distinct from c.owner_principal_id);

  with gone as (
    delete from memory_targets t
     where t.workspace_id = v_workspace and t.memory_id = any (v_ids) and t.state = 'waiting'
    returning t.memory_id
  )
  update memories m set targeted_at = null
    from (select distinct g.memory_id from gone g) w
   where m.workspace_id = v_workspace and m.id = w.memory_id and m.targeted_at is not null;

  return query
    select i.id from unnest(v_ids) as i(id)
     where not exists (select 1 from chunks c
                        where c.workspace_id = v_workspace and c.owner_kind = 'memory'
                          and c.owner_id = i.id)
        or exists (select 1 from chunks c
                    where c.workspace_id = v_workspace and c.owner_kind = 'memory'
                      and c.owner_id = i.id and octet_length(c.text_enc) > 31
                      and c.id <> all (coalesce(p_chunks, '{}'::uuid[])));
end $$;

revoke execute on function memories_moved(uuid[], uuid[], text[]) from public;
grant execute on function memories_moved(uuid[], uuid[], text[]) to onebrain_app;
