-- Replaced: 431-key-sign-in.sql replaces touch_agent_key below, and its sign_in_agent_key is what the API
-- signs a key in with.
--
-- Agent keys: resolving a key to its agent and workspace, creating and deleting agent
-- principals, and who may change keys. Safe to run again.

-- The caller itself, not the person it acts for, is an admin member of the current workspace.
-- Agents are never workspace members, so an agent key never passes, whoever owns it. Nor does an
-- admin's board (app_board, 01-settings.sql).
create or replace function is_admin_person() returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select not app_board() and exists (
    select 1 from workspace_members
     where workspace_id = app_workspace_id() and principal_id = app_principal_id()
       and role = 'admin')
$$;

-- Sign-in for an agent key: runs before any workspace is known, so it cannot go through the
-- policies. Only live keys (not revoked, not expired) of live agents. A deleted owner, like an
-- owner who left the workspace, gives owner_role null, which the caller refuses.
create or replace function resolve_agent_key(p_key_id text)
  returns table (key_id text, secret_hash text, scopes text[], path_prefix text, agent_id uuid,
                 agent_name text, workspace_id uuid, workspace_slug text, owner_kind text,
                 owner_principal_id uuid, owner_role text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select k.key_id, k.secret_hash, k.scopes, k.path_prefix, a.id, a.display_name,
         w.id, w.slug, a.owner_kind, a.owner_principal_id, m.role
    from agent_keys k
    join principals a on a.id = k.agent_principal_id and a.kind = 'agent'
                     and a.workspace_id = k.workspace_id and a.deleted_at is null
    join workspaces w on w.id = k.workspace_id
    left join principals o on o.id = a.owner_principal_id and o.deleted_at is null
    left join workspace_members m on m.workspace_id = k.workspace_id and m.principal_id = o.id
   where k.key_id = p_key_id and k.revoked_at is null
     and (k.expires_at is null or k.expires_at > now())
$$;

-- At most one write a minute per key.
create or replace function touch_agent_key(p_key_id text) returns void
  language sql security definer set search_path = public, pg_temp as $$
  update agent_keys set last_used_at = now()
   where key_id = p_key_id
     and (last_used_at is null or last_used_at < now() - interval '1 minute')
$$;

-- A key captured a source: GET status shows a machine's last capture (395-status.sql). Called in the
-- capture's transaction, so only for the caller's own key. At most one write a minute per key.
create or replace function touch_agent_key_capture(p_key_id text) returns void
  language sql security definer set search_path = public, pg_temp as $$
  update agent_keys set last_captured_at = now()
   where key_id = p_key_id and workspace_id = app_workspace_id()
     and agent_principal_id = app_principal_id()
     and (last_captured_at is null or last_captured_at < now() - interval '1 minute')
$$;

-- onebrain_app only reads principals, so an agent principal is created here. p_owner null means
-- workspace-owned. The domain checks the caller and the owner first; these raises are backstops.
create or replace function create_agent(p_name text, p_owner uuid) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  if not is_admin_person() then
    raise exception 'workspace admins only' using errcode = 'OB403';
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

-- Marks the agent deleted instead of removing the row: what it owns keeps its owner, history keeps
-- its author, sign-in and the agent-name index skip it, and no foreign key can refuse. As the
-- owner, row-level security does not apply here, so every statement names the workspace itself
-- (grants.grantee_id has no foreign key). False when no live agent of this workspace has the id.
create or replace function delete_agent(p_agent uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not is_admin_person() then
    raise exception 'workspace admins only' using errcode = 'OB403';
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

-- Keys: replaces 02's policy of the same name. Every transaction of the workspace sees its keys;
-- only a person who is a workspace admin inserts or updates them. The API never deletes a key.
select onebrain_deploy.policy('agent_keys', 'agent_keys_app', $ddl$
create policy agent_keys_app on agent_keys for all to onebrain_app
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()) and is_admin_person())
$ddl$);
revoke delete on agent_keys from onebrain_app;

revoke execute on function is_admin_person(), resolve_agent_key(text), touch_agent_key(text),
  touch_agent_key_capture(text), create_agent(text, uuid), delete_agent(uuid) from public;
grant execute on function is_admin_person(), resolve_agent_key(text), touch_agent_key(text),
  touch_agent_key_capture(text), create_agent(text, uuid), delete_agent(uuid) to onebrain_app;
