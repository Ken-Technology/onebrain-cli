-- Loop round 2, task 47: settle_improvement locks the cited memories in id order before it updates
-- them. Replaces the function of 77-settle-improvement.sql, with the same signature and grants;
-- its rule is unchanged. Safe to run again.
--
-- An accept updated its memories in whatever order the update met them, while delete_source
-- (83-loop-orphans.sql) locks a session's memories in id order. An accept and the delete of a
-- session one of its memories cites could each hold a row the other waited for: a deadlock, which
-- the API answers as 503 busy. Both now take the rows in id order, so one waits for the other.
-- `for no key update` is the lock the update itself takes: nothing else waits longer than before.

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
    -- In id order, as delete_source takes them.
    perform 1 from memories m
     where m.workspace_id = v_ws and m.id = any (v_ids) and m.status = 'unreviewed'
     order by m.id
       for no key update;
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

revoke execute on function settle_improvement(uuid, text) from public;
-- core's accept and dismiss (onebrain_app, as the person who decided) and the loop's direct apply
-- (onebrain_loop inside withLoop, where the one-brain agent is the decider).
grant execute on function settle_improvement(uuid, text) to onebrain_app, onebrain_loop;
