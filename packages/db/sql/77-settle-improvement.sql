-- Task 19 (loop): whether a loop proposal's evidence may still feed its file, and what becomes of
-- its cited memories when it is decided. Safe to run again.
--
-- A loop proposal is an improvements row whose proposed_by is the workspace's one-brain agent
-- (loop_agent_id(), 72-loop-agent.sql). Its citations hold one { kind: 'memory', ref: <id> } per
-- memory used. The definer functions here filter every table by app_workspace_id(): the person who
-- accepts may read a cited memory without being able to change it, or (a memory private to
-- shared_by) not read it at all. None of them returns content.

-- The memory ids in a citations array. A ref that is not an id is skipped, never cast.
create or replace function cited_memory_ids(p_citations jsonb) returns uuid[]
language sql immutable as $$
  select coalesce(array_agg(distinct (c ->> 'ref')::uuid), '{}'::uuid[])
    from jsonb_array_elements(
           case when jsonb_typeof(p_citations) = 'array' then p_citations else '[]'::jsonb end) as c
   where c ->> 'kind' = 'memory'
     and c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;

-- The cited memories of a loop proposal that may not feed its node any more, sorted. Empty when
-- all may, and for an improvement that is not the loop's or not in the current workspace.
--   private_to set: the memory must still be private to that person, who must still read the node.
--   shared_by set:  a memory private to that person passes: they consented by accepting.
--   otherwise:      may_feed(the memory's place, the node) (73-readers-of.sql).
-- A memory is private to a person when it has no folder and they own it, or when its folder is
-- their private folder. A cited memory that no longer exists counts as restricted. The answer does
-- not depend on who asks: the tick and core's accept call the same function.
create or replace function restricted_evidence(p_improvement uuid) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with imp as (
    select i.workspace_id, i.node_id, i.private_to, i.shared_by, cited_memory_ids(i.citations) as ids
      from improvements i
     where i.id = p_improvement and i.workspace_id = app_workspace_id()
       and i.proposed_by = loop_agent_id()
  ),
  placed as (
    select c.id as cited_id, m.id is not null as found, m.folder_node_id, m.owner_principal_id,
           case when m.folder_node_id is null then m.owner_principal_id
                else (select f.owner_principal_id from nodes f
                       where f.workspace_id = imp.workspace_id and f.id = m.folder_node_id
                         and f.visibility::text = 'private')
           end as private_owner
      from imp
      cross join lateral unnest(imp.ids) as c(id)
      left join memories m on m.workspace_id = imp.workspace_id and m.id = c.id
  ),
  judged as (  -- one answer per place, not per memory: most cited memories share a folder
    select p.folder_node_id, p.owner_principal_id,
           case
             when imp.private_to is not null then
               coalesce(p.private_owner = imp.private_to, false)
               and owner_can_read(imp.private_to, imp.node_id)
             when p.private_owner = imp.shared_by then true
             else may_feed(p.folder_node_id, p.owner_principal_id, imp.node_id)
           end as ok
      from (select distinct folder_node_id, owner_principal_id, private_owner from placed where found) p
      cross join imp
  )
  select coalesce(array_agg(p.cited_id order by p.cited_id), '{}'::uuid[])
    from placed p
    left join judged j on j.folder_node_id is not distinct from p.folder_node_id
                      and j.owner_principal_id is not distinct from p.owner_principal_id
   where not p.found or not coalesce(j.ok, false)
$$;

-- Deletes the memory_targets rows that tie a loop proposal's restricted memories to its node: a
-- memory that may not feed a node must not wait on it. The loop role has no delete on
-- memory_targets (71-loop-role.sql); this is its one way, and it reaches no other row. Returns the
-- number of rows deleted.
create or replace function drop_restricted_targets(p_improvement uuid) returns integer
language sql volatile security definer set search_path = public, pg_temp as $$
  with gone as (
    delete from memory_targets t
     using improvements i
     where i.id = p_improvement and i.workspace_id = app_workspace_id()
       and t.workspace_id = i.workspace_id and t.node_id = i.node_id
       and t.memory_id = any ((select restricted_evidence(p_improvement))::uuid[])
    returning 1
  )
  select count(*)::integer from gone
$$;

-- What becomes of a decided loop proposal's cited memories. accepted: the unreviewed ones become
-- accepted and their rows for the node cited. dismissed: their rows for the node become considered
-- at the node's current version, so the next tick does not draft them again. Exactly the memories
-- in the improvement's citations, nothing else. Returns how many of them exist; 0, with nothing
-- changed, for an improvement that is not the loop's or not in the current workspace. Refuses
-- unless the improvement's status already is the outcome and the caller is who decided it: the
-- person in core's accept or dismiss, or the one-brain agent in the loop's direct apply.
create or replace function settle_improvement(p_improvement uuid, p_outcome text) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_imp improvements%rowtype;
  v_ids uuid[];
  v_version integer;
begin
  if p_outcome is null or p_outcome not in ('accepted', 'dismissed') then
    raise exception 'an improvement is settled as accepted or dismissed' using errcode = 'OB403';
  end if;
  select * into v_imp from improvements
   where id = p_improvement and workspace_id = v_ws and proposed_by = loop_agent_id();
  if not found then
    return 0;
  end if;
  if v_imp.status <> p_outcome or v_imp.decided_by is distinct from app_principal_id() then
    raise exception 'only the one who decided an improvement may settle it' using errcode = 'OB403';
  end if;
  select coalesce(array_agg(m.id), '{}'::uuid[]) into v_ids
    from memories m
   where m.workspace_id = v_ws and m.id = any (cited_memory_ids(v_imp.citations));
  if p_outcome = 'accepted' then
    update memories set status = 'accepted'
     where workspace_id = v_ws and id = any (v_ids) and status = 'unreviewed';
    update memory_targets
       set state = 'cited', improvement_id = p_improvement, considered_version = null, updated_at = now()
     where workspace_id = v_ws and node_id = v_imp.node_id and memory_id = any (v_ids);
  else
    select coalesce(n.current_version, 0) into v_version
      from nodes n where n.workspace_id = v_ws and n.id = v_imp.node_id;
    update memory_targets
       set state = 'considered', improvement_id = null, considered_version = coalesce(v_version, 0),
           updated_at = now()
     where workspace_id = v_ws and node_id = v_imp.node_id and memory_id = any (v_ids);
  end if;
  return cardinality(v_ids);
end $$;

revoke execute on function cited_memory_ids(jsonb), restricted_evidence(uuid),
  drop_restricted_targets(uuid), settle_improvement(uuid, text) from public;
-- restricted_evidence: the tick (onebrain_loop) and core's accept in the reviewer's transaction
-- (onebrain_app).
grant execute on function restricted_evidence(uuid) to onebrain_loop, onebrain_app;
-- drop_restricted_targets: the tick only.
grant execute on function drop_restricted_targets(uuid) to onebrain_loop;
-- settle_improvement: core's accept and dismiss (onebrain_app, as the person who decided) and the
-- loop's direct apply (onebrain_loop inside withLoop, where the one-brain agent is the decider).
grant execute on function settle_improvement(uuid, text) to onebrain_app, onebrain_loop;
-- cited_memory_ids is called only by the functions above, which run as their owner.
