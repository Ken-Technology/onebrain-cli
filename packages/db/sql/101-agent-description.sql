-- Web wiring, task 20: an agent's description. Safe to run again.
--
-- principals_app is select only, so a definer function writes it, for whoever may revoke the
-- agent's keys (agent_key_right, 22-agent-owners.sql): an owned agent's owner or a workspace
-- admin, a workspace agent's admins. As delete_agent: false when no live agent of the current
-- workspace has the id, OB403 when there is one the caller may not change. The domain trims the
-- text and checks the caller first; this is the backstop.
create or replace function set_agent_description(p_agent uuid, p_description text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if agent_key_right(p_agent) is null then
    if exists (select 1 from principals
                where id = p_agent and kind = 'agent' and workspace_id = app_workspace_id()
                  and deleted_at is null) then
      raise exception 'the agent''s owner or a workspace admin only' using errcode = 'OB403';
    end if;
    return false;
  end if;
  update principals set description = p_description
   where id = p_agent and kind = 'agent' and workspace_id = app_workspace_id()
     and deleted_at is null;
  return found;
end $$;

revoke execute on function set_agent_description(uuid, text) from public;
grant execute on function set_agent_description(uuid, text) to onebrain_app;
