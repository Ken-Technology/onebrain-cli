-- Who may create an agent and change its keys. Replaces 21's create_agent, delete_agent and
-- agent_keys policy. An agent owned by a person: only that person creates it and its keys, because a
-- key acts as its owner; the owner and any workspace admin may revoke its keys and delete it. A
-- workspace-owned agent: workspace admins only. The domain checks the same first; these are
-- backstops. Safe to run again.

-- What the calling person may do with a live agent of the current workspace: 'create' (create its
-- keys, revoke them, delete it), 'revoke' (revoke its keys, delete it), or null (nothing, or no
-- such agent). Uses app_principal_id, never app_acts_as: an agent is never an agent's owner and
-- never a workspace member, so an agent key gets null whoever owns it. So does a board
-- (app_board, 01-settings.sql), for its person's own agents too: a key acts as its owner, with all
-- that person may do, and a board is an editor at most.
create or replace function agent_key_right(p_agent uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when app_board() then null
    when a.owner_principal_id is null then case when is_admin_person() then 'create' end
    when a.owner_principal_id = app_principal_id() and exists (
           select 1 from workspace_members m
            where m.workspace_id = app_workspace_id() and m.principal_id = app_principal_id())
      then 'create'
    when is_admin_person() then 'revoke'
  end
  from principals a
  where a.id = p_agent and a.kind = 'agent' and a.workspace_id = app_workspace_id()
    and a.deleted_at is null
$$;

-- p_owner null means workspace-owned, which only an admin creates. Otherwise p_owner must be the
-- calling person: any member creates agents they own, and nobody creates one for someone else.
create or replace function create_agent(p_name text, p_owner uuid) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  if app_board() then  -- as agent_key_right: its agent would act as the whole person
    raise exception 'a board makes no agent' using errcode = 'OB403';
  end if;
  if p_owner is null then
    if not is_admin_person() then
      raise exception 'workspace admins only' using errcode = 'OB403';
    end if;
  elsif p_owner is distinct from app_principal_id() then
    raise exception 'only its owner creates an owned agent' using errcode = 'OB403';
  end if;
  if p_owner is not null and not exists (
       select 1 from workspace_members m join principals p on p.id = m.principal_id
        where m.workspace_id = app_workspace_id() and m.principal_id = p_owner
          and p.kind = 'user' and p.deleted_at is null) then
    raise exception 'the owner is not a member of this workspace' using errcode = '22023';
  end if;
  -- Live agents only, as principals_agent_name_idx; a race past this check hits that index (23505 too).
  if exists (select 1 from principals
              where kind = 'agent' and workspace_id = app_workspace_id()
                and display_name = p_name and deleted_at is null) then
    raise exception 'an agent with this name exists' using errcode = '23505';
  end if;
  insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
  values ('agent', p_name, app_workspace_id(),
          case when p_owner is null then 'workspace' else 'user' end, p_owner)
  returning id into v_id;
  return v_id;
end $$;

-- As 21's, but its owner may delete an owned agent too. False when no live agent of this workspace
-- has the id; OB403 when there is one the caller may not delete.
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

-- Keys: replaces 21's policy of the same name. Every transaction of the workspace sees its keys;
-- the agent's owner or a workspace admin changes them. The trigger below narrows that.
select onebrain_deploy.policy('agent_keys', 'agent_keys_app', $ddl$
create policy agent_keys_app on agent_keys for all to onebrain_app
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id())
              and agent_key_right(agent_principal_id) is not null)
$ddl$);

-- Only the right 'create' inserts a key, and an update only revokes a live key. A key with a scope
-- over the coding agents (AMEM-161) needs an agent with an owner, and one that steers or manages them
-- an owner who is a workspace admin: 'create' on an owned agent means the caller is that owner. Acts
-- only for onebrain_app, as 30-access.sql's triggers do: touch_agent_key and delete_agent run as the
-- owner.
create or replace function refuse_agent_key_change() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if tg_op = 'INSERT' then
      if agent_key_right(new.agent_principal_id) is distinct from 'create' then
        raise exception 'only the agent''s owner creates its keys' using errcode = 'OB403';
      end if;
      if new.scopes && array['agents:read', 'agents:control', 'agents:admin']
         and not exists (select 1 from principals a
                          where a.id = new.agent_principal_id
                            and a.owner_principal_id = app_principal_id()) then
        raise exception 'an agent with no owner has no scope over coding agents' using errcode = 'OB403';
      end if;
      if new.scopes && array['agents:control', 'agents:admin'] and not is_admin_person() then
        raise exception 'only an admin''s key steers or manages coding agents' using errcode = 'OB403';
      end if;
    elsif old.revoked_at is not null
          or (to_jsonb(new) - 'revoked_at') is distinct from (to_jsonb(old) - 'revoked_at') then
      raise exception 'a key only changes by being revoked' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_keys', 'agent_keys_owner_only', $ddl$
create trigger agent_keys_owner_only before insert or update on agent_keys
  for each row execute function refuse_agent_key_change()
$ddl$);

revoke execute on function agent_key_right(uuid), create_agent(text, uuid), delete_agent(uuid),
  refuse_agent_key_change() from public;
grant execute on function agent_key_right(uuid), create_agent(text, uuid), delete_agent(uuid)
  to onebrain_app;
