-- The loop's one-brain agent is never deleted. Three guards on a loop proposal ask "is this the
-- loop's" by comparing proposed_by with loop_agent_id() (72-loop-agent.sql), which skips a deleted
-- agent: who may read it (82-evidence-visibility.sql), whether its evidence may still feed its file
-- and what becomes of its memories (77-settle-improvement.sql). With the agent deleted and a new
-- one made by the next settings save, every proposal of the old agent lost all three: a person
-- who may not read a cited memory could read its title, its why and its drafted body.
--
-- Replaces 22-agent-owners.sql's delete_agent: its rule word for word, plus one refusal, after the
-- rights check so a caller who may not delete the agent learns nothing new. To stop the loop an
-- admin switches it off (loop_settings.enabled); the agent stays. Safe to run again.
create or replace function delete_agent(p_agent uuid) returns boolean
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
  if exists (select 1 from loop_settings
              where workspace_id = app_workspace_id() and agent_id = p_agent) then
    raise exception 'Switch the loop off instead' using errcode = 'OB403';
  end if;
  update principals set deleted_at = now()
   where id = p_agent and kind = 'agent' and workspace_id = app_workspace_id()
     and deleted_at is null;
  if not found then
    return false;
  end if;
  update agent_keys set revoked_at = now()
   where workspace_id = app_workspace_id() and agent_principal_id = p_agent
     and revoked_at is null;
  delete from grants
   where workspace_id = app_workspace_id() and grantee_kind = 'principal'
     and grantee_id = p_agent;
  delete from group_members where workspace_id = app_workspace_id() and principal_id = p_agent;
  return true;
end $$;

revoke execute on function delete_agent(uuid) from public;
grant execute on function delete_agent(uuid) to onebrain_app;
