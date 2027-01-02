-- access_level (packages/db/sql/30-access.sql) as it was before DEV-37711, word for word: the SQL
-- function whose answers the plpgsql one is held to. packages/db/test/access-rule-plan.test.ts makes
-- it under the name access_level_before, and puts it back under its own name for what a policy says.
create or replace function access_level(p_id uuid, p_ancestors uuid[], p_visibility text, p_owner uuid,
                                        p_access text, p_deleted boolean) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  with me as (select app_workspace_id() as ws, app_acts_as() as who),
  my_role as (  -- an editor's for an admin's board (board_role, 01-settings.sql)
    select board_role(m.role::text) as role from workspace_members m, me
    where m.workspace_id = me.ws and m.principal_id = me.who
  ),
  path as (
    select p.access::text as access, p.deleted_at is not null as deleted
    from nodes p, me
    where p.workspace_id = me.ws and p.id = any (coalesce(p_ancestors, '{}'::uuid[])) and p.id <> p_id
    union all
    select p_access, p_deleted
  ),
  granted as (
    select max(case g.role::text when 'manage' then 3 when 'edit' then 2 else 1 end) as level
    from grants g, me
    where g.workspace_id = me.ws
      and g.node_id = any (coalesce(p_ancestors, '{}'::uuid[]) || p_id)
      and ((g.grantee_kind::text = 'principal' and g.grantee_id = me.who)
        or (g.grantee_kind::text = 'group' and g.grantee_id in (
              select gm.group_id from group_members gm where gm.workspace_id = me.ws and gm.principal_id = me.who)))
  ),
  facts as (
    select bool_or(deleted) as deleted,
           coalesce(bool_or(access = 'restricted'), false) as restricted,  -- a file's own access is null
           (select role from my_role) as role,
           coalesce((select level from granted), 0) as grant_level
    from path
  )
  select case
    when deleted then null
    when p_visibility = 'private' then
      case when p_owner = (select who from me) then 'manage' end  -- the owner's alone; grants and roles do not count
    when role = 'admin' or grant_level = 3 then 'manage'
    when grant_level = 2 or (role = 'editor' and not restricted) then 'edit'
    when grant_level = 1 or (role is not null and not restricted) then 'view'
  end
  from facts
$$;
