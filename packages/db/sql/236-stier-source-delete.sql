-- S-tier task 36 (item 30): forgetting follows the source, for every kind. Replaces
-- 83-loop-orphans.sql's delete_source, which this file sorts after; same name, arguments, return
-- type and grants. Two changes:
--   1. A session, an upload, an agent's save (agent_save) and an import can be deleted.
--   2. The orphan rule is "no source left": a memory this source supported (its own source, or a
--      quote from it) is deleted when, after the delete, it has no source of its own
--      (source_item_id, set null by its foreign key) and no quote from another source. For a session
--      or an upload that is the old rule; a memory saved through remember keeps its own source, so
--      a session that quoted it never takes it, and its own source's delete takes it unless a
--      quote from elsewhere keeps it. No kind marker is read. This is the "saved, not extracted"
--      marker of interfaces 6.5 while a memory still has its own source; once that source is
--      gone the memory goes with its last quote, as an extracted one always has.
-- Task 112 adds a third: a memory that outlives the source loses the tier the source gave it.
-- Task 145 reads that tier from the source (source_items.source_tier, the save's own) where it has
-- one, and leaves a memory it drops to tier 4 or weaker, never checked, waiting for its check: the
-- ids go to the caller through the setting onebrain.source_waiting, for this transaction, which
-- queues them after its commit (sources/delete.ts). Not an answer column: 83's file states the
-- answer on every run, and a return type cannot be replaced.
-- Task 163 reads a quote's own tier first (memory_evidence.source_tier, the tier it was saved
-- with): the loop tiers each quote of a session or an upload on its own, so the web output in a
-- session is 6 although the session's kind reads 3.
-- The locks, in the order 83's header gives: the workspace key's row, the source's extraction rows,
-- the source, the dedupe lock of every memory it supports, those memories' rows, each orphan's
-- chunk lock. Safe to run again.
-- Task 129: no statement reads memories by an empty v_cited or v_gone. An "= any" over an empty
-- array matches no row, so the planner may prove any partial index's predicate from it and, on
-- statistics older than the rows, read that whole index for the workspace (every superseding,
-- private or sourced memory) to find nothing. Nor does the tier update ask for a source on its
-- own: that let a generic plan read every sourced memory of the workspace.
create or replace function delete_source(p_source uuid)
returns table (quote_count integer, memory_count integer)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_row source_items%rowtype;
  v_cited uuid[];
  v_gone uuid[] := '{}';
  v_key text;
  v_id uuid;
  v_key_active boolean;
  v_waiting uuid[] := '{}';
begin
  -- Cleared first: a call that deletes nothing leaves no ids of an earlier call in this transaction.
  perform set_config('onebrain.source_waiting', '', true);
  v_key_active := coalesce(lock_workspace_key() = 'active', false);
  perform 1 from extractions x
    where x.workspace_id = v_ws and x.source_item_id = p_source
    order by x.id
    for update;
  select * into v_row from source_items
   where workspace_id = v_ws and id = p_source
   for update;
  if not found then
    return;
  end if;
  if v_row.kind not in ('session', 'upload', 'agent_save', 'import') then
    raise exception 'this kind of source cannot be deleted' using errcode = 'OB403';
  end if;
  if v_row.folder_node_id is null then
    if v_row.owner_principal_id is distinct from app_acts_as() then
      raise exception 'only its owner may delete a private source' using errcode = 'OB403';
    end if;
  elsif not can_write(v_row.folder_node_id) then
    raise exception 'deleting a source needs write access to its folder' using errcode = 'OB403';
  end if;

  -- The source is locked: no quote from it can be added from here on.
  select count(*)::integer into quote_count
    from memory_evidence e
   where e.workspace_id = v_ws and e.source_item_id = p_source;
  -- Every memory it supports: it is the memory's own source, or the memory has a quote from it.
  -- Two lookups, by memories_source_item_idx and memory_evidence_source_item_idx: an "or exists"
  -- over memories reads every memory of the workspace.
  select coalesce(array_agg(c.id order by c.id), '{}'::uuid[]) into v_cited
    from (select m.id from memories m
           where m.workspace_id = v_ws and m.source_item_id = p_source
          union
          select e.memory_id from memory_evidence e
           where e.workspace_id = v_ws and e.source_item_id = p_source) c (id);

  if cardinality(v_cited) > 0 then -- not one read by an empty array (task 129, above)
    for v_key in
      select distinct m.dedupe_key from memories m
       where m.workspace_id = v_ws and m.id = any (v_cited)
       order by 1
    loop
      perform pg_advisory_xact_lock(hashtextextended(v_key, 0));
    end loop;
    perform 1 from memories m
      where m.workspace_id = v_ws and m.id = any (v_cited)
      order by m.id
      for update;
  end if;

  delete from source_items where workspace_id = v_ws and id = p_source;

  -- Whatever the status: a retired, rejected or ended memory holds the source's text too.
  if cardinality(v_cited) > 0 then
    select coalesce(array_agg(m.id order by m.id), '{}'::uuid[]) into v_gone
      from memories m
     where m.workspace_id = v_ws and m.id = any (v_cited)
       and m.source_item_id is null
       and not exists (select 1 from memory_evidence e
                        where e.workspace_id = m.workspace_id and e.memory_id = m.id);
  end if;

  if cardinality(v_gone) > 0 then
    foreach v_id in array v_gone loop
      perform pg_advisory_xact_lock(hashtextextended(v_id::text, 0));
    end loop;
    -- chunk_embeddings goes with its chunk (chunk_embeddings_chunk_fk).
    delete from chunks c
     where c.workspace_id = v_ws and c.owner_kind = 'memory' and c.owner_id = any (v_gone);
    if v_key_active and loop_agent_id() is not null then -- lock 1 above
      insert into loop_orphans (workspace_id, memory_id, on_behalf_of)
      select m.workspace_id, m.id, m.on_behalf_of
        from memories m
       where m.workspace_id = v_ws and m.id = any (v_gone)
      on conflict (workspace_id, memory_id) do nothing;
    end if;
    delete from memories m where m.workspace_id = v_ws and m.id = any (v_gone);
  end if;

  -- A memory that outlives the source keeps no tier the source gave it (S-tier task 112). When this
  -- source can have given the memory its tier, the sources left give it again, the strongest of
  -- them. Each gives the tier its quote was saved with (memory_evidence.source_tier, task 163): the
  -- loop's tier for that one quote, or the save's. A memory's own source gives its quote's, when
  -- the memory has one from it. Without one (a quote older than the column, or a saved memory's own
  -- source, which it does not quote), the source's tier is the save's own (source_tier, task 145):
  -- a person's web save is 1 and an agent's 4, both of kind agent_save. A source with none either
  -- (a session or an upload, or a save older than the column) is read by its kind as
  -- 223-stier-trust-tiers.sql reads one: upload 1, session 3, agent_save 4, import 5, any other
  -- kind 6. Never stronger than before: only a weaker tier is written. A memory it drops to 4 or
  -- weaker that was never checked waits for its check (D7), as an agent's save does: the lift
  -- that made it stronger cleared that. A memory without a source of its own joins no
  -- source_items row.
  if cardinality(v_cited) > cardinality(v_gone) then -- one outlives it (v_gone is in v_cited)
    with dropped as (
      update memories m
         set source_tier = t.tier,
             verify_state = case when t.tier >= 4 and m.verify_state is null then 'waiting'
                                 else m.verify_state end
        from (select r.id,
                     min(coalesce(r.quote_tier, s.source_tier,
                                  case s.kind when 'upload' then 1 when 'session' then 3
                                              when 'agent_save' then 4 when 'import' then 5
                                              else 6 end)) as tier
                from (select m2.id, m2.source_item_id as source_id, q.source_tier as quote_tier
                        from memories m2
                        left join memory_evidence q
                          on q.workspace_id = m2.workspace_id and q.memory_id = m2.id
                         and q.source_item_id = m2.source_item_id
                       where m2.workspace_id = v_ws and m2.id = any (v_cited)
                      union
                      select e.memory_id, e.source_item_id, e.source_tier from memory_evidence e
                       where e.workspace_id = v_ws and e.memory_id = any (v_cited)) r
                join source_items s on s.workspace_id = v_ws and s.id = r.source_id
               group by r.id) t
       where m.workspace_id = v_ws and m.id = t.id and m.id = any (v_cited)
         and coalesce(m.source_tier, 4) = any (case when v_row.source_tier is not null
                                                     then array[v_row.source_tier]
                                                   when v_row.kind = 'upload' then array[1]
                                                   when v_row.kind = 'session' then array[2, 3]
                                                   when v_row.kind = 'agent_save' then array[1, 4]
                                                   else array[5] end)
         and t.tier > coalesce(m.source_tier, 4)
      returning m.id, m.verify_state)
    select coalesce(array_agg(d.id order by d.id), '{}'::uuid[]) into v_waiting
      from dropped d
     where d.verify_state = 'waiting';
  end if;

  perform set_config('onebrain.source_waiting', array_to_string(v_waiting, ','), true);
  memory_count := cardinality(v_gone);
  return next;
end $$;

revoke execute on function delete_source(uuid) from public;
-- The API role, in the person's own transaction. Neither the loop nor the worker deletes a source.
grant execute on function delete_source(uuid) to onebrain_app;
