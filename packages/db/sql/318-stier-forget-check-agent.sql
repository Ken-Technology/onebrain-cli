-- S-tier task 200 (DEV-17384, D16): a save the embedder gave no vector is checked against what was
-- forgotten once its first vector is stored (retireRestatedSaves, packages/domain/src/loop/
-- forgotten.ts), and retired as the one-brain agent when it restates a forget. withLoop acts as
-- that agent, and a workspace where the loop was never on has none, so there the reworded save
-- stayed live. This makes it on first use, as loop_settle_workspaces() (307-stier-settle-everywhere
-- .sql) and loop_tend_workspaces() (316-stier-tend-everywhere.sql) do: for the current workspace
-- (app.workspace_id), only when its key is active and a forget is kept there, a live one-brain agent
-- and a settings row if it has none, with the loop left off and no cap. Answers the agent's id, or
-- null: no forget kept, the key not active, or another live agent named one-brain (23505). Granted
-- to onebrain_loop only. Ids only. Safe to run again.
create or replace function loop_forget_check_agent() returns uuid
  language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_agent uuid;
begin
  if v_ws is null
     or not exists (select 1 from workspace_keys k
                     where k.workspace_id = v_ws and k.state = 'active')
     or not exists (select 1 from forgotten_memories f where f.workspace_id = v_ws) then
    return null;
  end if;
  insert into loop_settings (workspace_id) values (v_ws) on conflict (workspace_id) do nothing;
  -- An admin who switches the loop on now takes turns with this (ensure_loop_agent).
  perform 1 from loop_settings where workspace_id = v_ws for update;
  v_agent := loop_agent_id();
  if v_agent is null then
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'one-brain', v_ws, 'workspace')
    returning id into v_agent;
    update loop_settings set agent_id = v_agent, updated_at = now() where workspace_id = v_ws;
  end if;
  return v_agent;
exception when unique_violation then
  return null;
end $$;

revoke execute on function loop_forget_check_agent() from public;
grant execute on function loop_forget_check_agent() to onebrain_loop;
