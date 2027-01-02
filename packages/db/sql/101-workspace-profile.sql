-- Web wiring, task 19: a workspace's name and region, and a person's own profile. Safe to run
-- again.

-- PATCH /v1/workspaces/{workspace} with a name. The app roles may only read workspaces, so a
-- definer function sets it, behind the wall set_capture_folder uses (44-capture-folder.sql):
-- lifecycle_check_admin refuses anyone but a person who is an admin of the transaction's
-- workspace. The domain trims and checks the name.
create or replace function set_workspace_name(p_workspace uuid, p_name text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set name = p_name where id = p_workspace;
end $$;

-- The region of the current workspace's organization. A member who is not in the organization
-- cannot read it (organizations_app, 02-workspace-policies.sql). Null for a caller who is not in
-- the workspace.
create or replace function workspace_region() returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select o.region
    from workspaces w join organizations o on o.id = w.organization_id
   where w.id = app_workspace_id()
     and app_workspace_id() in (select my_workspace_ids())
$$;

-- PATCH /v1/me: the calling person's name, title and time zone. principals_app is select only,
-- so this writes the caller's own row and no other. The domain merges the fields not sent and
-- checks the values. An agent has no row to change here.
create or replace function update_my_profile(p_display_name text, p_title text, p_timezone text)
  returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update principals p
     set display_name = p_display_name, title = p_title, timezone = p_timezone
   where p.id = app_principal_id() and p.kind = 'user' and p.deleted_at is null;
  if not found then
    raise exception 'Only a person can do this, not an agent' using errcode = 'OB403';
  end if;
end $$;

revoke execute on function set_workspace_name(uuid, text), workspace_region(),
  update_my_profile(text, text, text) from public;
grant execute on function set_workspace_name(uuid, text), workspace_region(),
  update_my_profile(text, text, text) to onebrain_app;
