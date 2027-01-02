-- Loop task 45: a superseded proposal on a file a person deleted frees its memories, as one on a
-- file with no version does. dueTargets drafts no deleted file (propose/select.ts) and
-- untargetedMemories takes only a memory with no row (cluster.ts), so a row left on a deleted file
-- would keep its memory from every draft for good.
--
-- Replaces 94-loop-outdated.sql's drop_superseded_targets: its rule word for word, with a deleted
-- node freed like a node with no version. Only a file at version 0 that is still there is
-- soft-deleted after (a deleted node is gone already). Safe to run again.
create or replace function drop_superseded_targets(p_improvement uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_imp improvements%rowtype;
  v_free boolean;
  v_dropped integer;
begin
  select * into v_imp from improvements
   where id = p_improvement and workspace_id = v_ws and proposed_by = loop_agent_id()
     and status = 'superseded';
  if not found then
    return 0;
  end if;
  select coalesce(n.current_version, 0) = 0 or n.deleted_at is not null into v_free
    from nodes n where n.workspace_id = v_ws and n.id = v_imp.node_id;
  delete from memory_targets t
   where t.workspace_id = v_ws and t.node_id = v_imp.node_id
     and t.memory_id = any (cited_memory_ids(v_imp.citations))
     and (t.improvement_id = p_improvement or t.improvement_id is null)
     and (coalesce(v_free, false) or t.memory_id = any (outdated_evidence(p_improvement)));
  get diagnostics v_dropped = row_count;
  if coalesce(v_free, false) then
    update nodes set deleted_at = now()
     where workspace_id = v_ws and id = v_imp.node_id and deleted_at is null
       and kind = 'file' and coalesce(current_version, 0) = 0
       and not exists (select 1 from improvements i
                        where i.workspace_id = v_ws and i.node_id = v_imp.node_id
                          and i.status = 'pending');
  end if;
  return v_dropped;
end $$;

revoke execute on function drop_superseded_targets(uuid) from public;
-- The tick only.
grant execute on function drop_superseded_targets(uuid) to onebrain_loop;
