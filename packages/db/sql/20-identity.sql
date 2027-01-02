-- Identity: the definer functions that create organizations, workspaces and members, and the
-- admin-only write rules on members and groups. Safe to run again.
--
-- Errors: OB403 refuses the caller (the API answers 403), P0002 is "no such thing" and 23505
-- "already there"; packages/domain/src/identity/pg-errors.ts maps them.

-- The caller itself, not the person it acts for: agents are never workspace members, so an agent
-- key never passes, even when its person is an admin. Nor does an admin's board (app_board,
-- 01-settings.sql).
create or replace function is_workspace_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select not app_board() and exists (
    select 1 from workspace_members
     where workspace_id = app_workspace_id() and principal_id = app_principal_id() and role = 'admin')
$$;

-- The caller's workspaces with its role in each. A definer function, because the roles sit in
-- other workspaces' workspace_members rows. A workspace an admin deleted is left out from the
-- request on, while the worker removes it (DEV-19275): GET /v1/me does not list it and PUT
-- /v1/me/workspace cannot pick it again. Its own address still answers (resolve_membership), so
-- an admin can send the delete again and see 404 once it is gone, unless a new workspace of theirs
-- took its slug meanwhile (DEV-19510: a slug is unique among the live workspaces only).
create or replace function my_workspaces() returns table (id uuid, slug text, name text, role text)
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id, w.slug, w.name, board_role(m.role)
    from workspace_members m join workspaces w on w.id = m.workspace_id
   where m.principal_id = app_principal_id() and w.delete_requested_at is null
  union all
  -- An agent lives in one workspace and carries its owner's role (null when the workspace owns it).
  select w.id, w.slug, w.name, m.role
    from principals a
    join workspaces w on w.id = a.workspace_id
    left join workspace_members m on m.workspace_id = a.workspace_id and m.principal_id = a.owner_principal_id
   where a.id = app_principal_id() and a.kind = 'agent' and a.deleted_at is null
     and w.delete_requested_at is null
$$;

-- Null when the person is not a member of that workspace.
create or replace function set_current_workspace(p_slug text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select w.id into v_id from my_workspaces() w where w.slug = p_slug;
  if v_id is not null then
    update principals set current_workspace_id = v_id where id = app_principal_id() and kind = 'user';
  end if;
  return v_id;
end $$;

-- The caller, a person, becomes the owner. Region takes its default, as in bootstrap.ts. No board
-- makes one, nor a workspace below: its person would own what the board is held out of.
create or replace function create_organization(p_name text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org uuid;
begin
  if app_board() or not exists (select 1 from principals
                  where id = app_principal_id() and kind = 'user' and deleted_at is null) then
    raise exception 'Only a person can create an organization' using errcode = 'OB403';
  end if;
  insert into organizations (name) values (p_name) returning id into v_org;
  insert into organization_members (organization_id, principal_id, role)
  values (v_org, app_principal_id(), 'owner');
  return v_org;
end $$;

-- An owner or admin of the organization creates it and becomes its admin.
create or replace function create_workspace(p_id uuid, p_organization uuid, p_name text, p_slug text)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_role text;
begin
  if app_board() then
    raise exception 'A board creates no workspace' using errcode = 'OB403';
  end if;
  select role into v_role from organization_members
   where organization_id = p_organization and principal_id = app_principal_id();
  if v_role is null then
    raise exception 'No such organization' using errcode = 'P0002';
  end if;
  if v_role not in ('owner', 'admin') then
    raise exception 'Only an organization owner or admin can create a workspace' using errcode = 'OB403';
  end if;
  insert into workspaces (id, organization_id, name, slug) values (p_id, p_organization, p_name, p_slug);
  insert into workspace_members (workspace_id, principal_id, role) values (p_id, app_principal_id(), 'admin');
  update principals set current_workspace_id = p_id
   where id = app_principal_id() and current_workspace_id is null;
  return p_id;
end $$;

-- Adds a person to the current workspace by email, creating the principal the first time. One who has
-- a sign-in and had left every workspace is the same person again, with what is theirs, and the
-- address may have changed hands meanwhile: added_again_at keeps them to the sign-ins they had
-- (claim_principal, 10-sign-in.sql).
create or replace function invite_member(p_email text, p_role text, p_display_name text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_email text := lower(trim(p_email));
  v_id uuid;
begin
  if not is_workspace_admin() then
    raise exception 'Only a workspace admin can add members' using errcode = 'OB403';
  end if;
  select id into v_id from principals where kind = 'user' and email = v_email;
  if v_id is null then
    insert into principals (kind, email, display_name)
    values ('user', v_email, coalesce(nullif(trim(p_display_name), ''), split_part(v_email, '@', 1)))
    returning id into v_id;
  end if;
  update principals set added_again_at = now()
   where id = v_id
     and (subject is not null
          or exists (select 1 from github_accounts where principal_id = v_id and used_at is not null))
     and not exists (select 1 from workspace_members where principal_id = v_id);
  if exists (select 1 from workspace_members
              where workspace_id = app_workspace_id() and principal_id = v_id) then
    raise exception 'Already a member' using errcode = '23505';
  end if;
  insert into workspace_members (workspace_id, principal_id, role) values (app_workspace_id(), v_id, p_role);
  update principals set current_workspace_id = app_workspace_id()
   where id = v_id and current_workspace_id is null;
  return v_id;
end $$;

-- Members and groups: every member reads them, only a workspace admin writes them. Each policy
-- replaces 02's of the same name; the wall is 02's expression, word for word.
do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  foreach t in array array['workspace_members', 'groups', 'group_members'] loop
    perform onebrain_deploy.policy(t, t || '_app', format(
      'create policy %I on %I for all to onebrain_app using (%s) with check (%s and is_workspace_admin())',
      t || '_app', t, wall, wall));
  end loop;
end $$;

-- A policy's using clause serves select and delete alike, so a delete is checked here. Definer
-- functions and foreign-key cascades run as onebrain_owner and pass. Not a definer function, so
-- current_user is the role running the statement. The nested if keeps is_workspace_admin(),
-- which only onebrain_app may execute, from being run for another role.
create or replace function refuse_non_admin_delete() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if not is_workspace_admin() then
      raise exception 'Only a workspace admin can do this' using errcode = 'OB403';
    end if;
  end if;
  return old;
end $$;

do $$
declare t text;
begin
  foreach t in array array['workspace_members', 'groups', 'group_members'] loop
    perform onebrain_deploy.trigger(t, t || '_admin_delete', format(
      'create trigger %I before delete on %I for each row execute function refuse_non_admin_delete()',
      t || '_admin_delete', t));
  end loop;
end $$;

-- The trigger function needs no grant: a trigger runs without its caller holding execute.
revoke execute on function is_workspace_admin(), my_workspaces(), set_current_workspace(text),
  create_organization(text), create_workspace(uuid, uuid, text, text),
  invite_member(text, text, text), refuse_non_admin_delete() from public;
grant execute on function is_workspace_admin(), my_workspaces(), set_current_workspace(text),
  create_organization(text), create_workspace(uuid, uuid, text, text),
  invite_member(text, text, text) to onebrain_app;
