-- The loop's identity: one workspace-owned agent named one-brain per workspace, created when an
-- admin first switches the loop on. It has no key and cannot sign in. Safe to run again.

-- The live one-brain agent of the current workspace, or null: no settings row, no agent yet, or a
-- deleted agent (delete_agent refuses the loop's own since 96-keep-loop-agent.sql). withLoop acts
-- as this principal.
create or replace function loop_agent_id() returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select s.agent_id
    from loop_settings s
    join principals p on p.id = s.agent_id and p.kind = 'agent'
                     and p.workspace_id = s.workspace_id and p.deleted_at is null
   where s.workspace_id = app_workspace_id()
$$;

-- Creates the agent if the workspace has no live one, and the settings row (off) if it has none.
-- Workspace admins only: OB403, which the API answers as 403. The agent is created as create_agent
-- creates a workspace-owned one (22-agent-owners.sql). When another live agent of the workspace is
-- already named one-brain, the insert fails on principals_agent_name_idx with 23505, which the
-- domain answers as 409 conflict.
create or replace function ensure_loop_agent() returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := app_workspace_id();
  v_id uuid;
begin
  if not is_workspace_admin() then
    raise exception 'workspace admins only' using errcode = 'OB403';
  end if;
  insert into loop_settings (workspace_id) values (v_workspace)
    on conflict (workspace_id) do nothing;
  -- The row lock makes two admins who switch the loop on at once take turns.
  perform 1 from loop_settings where workspace_id = v_workspace for update;
  v_id := loop_agent_id();
  if v_id is null then
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'one-brain', v_workspace, 'workspace')
    returning id into v_id;
    update loop_settings set agent_id = v_id, updated_at = now() where workspace_id = v_workspace;
  end if;
  return v_id;
end $$;

-- The workspaces the tick and the batch job walk: the loop is on and the key is active. It crosses
-- workspaces, so it is a definer function that does this one thing. Ids only.
create or replace function loop_workspaces() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select s.workspace_id
    from loop_settings s
    join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
   where s.enabled
   order by s.workspace_id
$$;

-- withLoop trusts loop_settings.agent_id as the loop's identity, so only ensure_loop_agent writes
-- it. Not a definer function, so current_user is the role running the statement: ensure_loop_agent
-- runs as the owner and passes. The loop role has no update on the column (71-loop-role.sql).
create or replace function loop_settings_guard_agent() returns trigger
  language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if (tg_op = 'INSERT' and new.agent_id is not null)
       or (tg_op = 'UPDATE' and new.agent_id is distinct from old.agent_id) then
      raise exception 'only ensure_loop_agent sets the loop agent' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('loop_settings', 'loop_settings_agent_guard', $ddl$
create trigger loop_settings_agent_guard before insert or update on loop_settings
  for each row execute function loop_settings_guard_agent()
$ddl$);

-- The one-brain agent has no key, whoever asks: a key would let a person act as the loop. A
-- definer function, so it reads the settings row whatever the inserting role may see.
create or replace function refuse_loop_agent_key() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from loop_settings
              where workspace_id = new.workspace_id and agent_id = new.agent_principal_id) then
    raise exception 'the one-brain agent has no keys' using errcode = 'OB403';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_keys', 'agent_keys_not_loop_agent', $ddl$
create trigger agent_keys_not_loop_agent before insert on agent_keys
  for each row execute function refuse_loop_agent_key()
$ddl$);

-- Trigger functions need no grant to fire.
revoke execute on function loop_agent_id(), ensure_loop_agent(), loop_workspaces(),
  loop_settings_guard_agent(), refuse_loop_agent_key() from public;
grant execute on function ensure_loop_agent() to onebrain_app;
grant execute on function loop_agent_id() to onebrain_app, onebrain_loop;
grant execute on function loop_workspaces() to onebrain_loop;
