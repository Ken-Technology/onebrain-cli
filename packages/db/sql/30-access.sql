-- Access: who may read, write and manage each node, decided once here and used by every policy.
-- "The caller" is app_acts_as(): an owned agent's person, or the agent or person itself.
-- A private node is exactly a node under me/ (nodes_private_path_check): its owner reads, writes and
-- manages it, and nobody else sees it, whatever their role or grants. A shared node never has a
-- private ancestor, so the shared rules below never meet one. Safe to run again.

-- The caller's level on one node, from the node's own fields and its stored ancestors. Policies
-- pass a row's fields directly, so it also answers for a row the current statement is inserting.
-- plpgsql, so that a connection keeps the plan: Postgres 17 plans an SQL function's body again for every
-- statement that calls it, ten times the work of the rule itself (DEV-37711). And force_generic_plan, or
-- it plans on every call once a workspace has a few grants, for each row of a statement over many too.
-- What it costs: a statement that asks this for 2,000 rows pays 5 to 15 us a row more than in SQL.
-- And a pooled connection keeps its plan until the next analyze, so a table that grows fast from almost
-- empty (nodes, grants, workspace_members) is read in full on every call until then. After nodes grew to
-- 20,000 rows with no analyze, a call read 467 pages in 6.7 ms, against 16 pages in 1.4 ms as an SQL
-- function. With usual autovacuum settings the analyze came after 2 to 17 seconds; after a bulk
-- import or a restore, run one.
create or replace function access_level(p_id uuid, p_ancestors uuid[], p_visibility text, p_owner uuid,
                                        p_access text, p_deleted boolean) returns text
language plpgsql stable security definer set search_path = public, pg_temp
set plan_cache_mode = force_generic_plan as $$
begin return (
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
); end $$;

-- The caller's level on a stored node. A null node is the workspace root, ranked by role alone.
create or replace function node_access(p_node uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when p_node is null then (
      select case board_role(m.role::text) when 'admin' then 'manage' when 'editor' then 'edit' else 'view' end
      from workspace_members m where m.workspace_id = app_workspace_id() and m.principal_id = app_acts_as())
    else (
      select access_level(n.id, n.ancestors, n.visibility::text, n.owner_principal_id, n.access::text, n.deleted_at is not null)
      from nodes n where n.id = p_node and n.workspace_id = app_workspace_id())
  end
$$;

create or replace function can_write(p_node uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(node_access(p_node) in ('edit', 'manage'), false)
$$;

create or replace function can_manage(p_node uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(node_access(p_node) = 'manage', false)
$$;

-- Every node the caller may read in the current workspace, in one pass. Must agree with node_access.
create or replace function readable_node_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with me as (select app_workspace_id() as ws, app_acts_as() as who),
  my_role as (
    select m.role::text as role from workspace_members m, me
    where m.workspace_id = me.ws and m.principal_id = me.who
  ),
  granted as (
    select g.node_id from grants g, me
    where g.workspace_id = me.ws
      and ((g.grantee_kind::text = 'principal' and g.grantee_id = me.who)
        or (g.grantee_kind::text = 'group' and g.grantee_id in (
              select gm.group_id from group_members gm where gm.workspace_id = me.ws and gm.principal_id = me.who)))
  ),
  facts as (
    select n.id,
           n.visibility::text = 'private' as is_private,
           n.owner_principal_id is not distinct from me.who as is_own,
           bool_or(p.deleted_at is not null) as deleted,
           coalesce(bool_or(p.access::text = 'restricted'), false) as restricted,  -- a file's own access is null
           bool_or(p.id in (select node_id from granted)) as granted
    from nodes n
    cross join me
    cross join lateral (select distinct x from unnest(n.ancestors || n.id) as x) as a
    join nodes p on p.id = a.x and p.workspace_id = me.ws
    where n.workspace_id = me.ws
    group by n.id, n.visibility, n.owner_principal_id, me.who
  )
  select coalesce(array_agg(f.id), '{}'::uuid[])
  from facts f
  where not f.deleted
    and case
      when f.is_private then f.is_own  -- under me/: the owner only
      else f.granted
        or exists (select 1 from my_role where role = 'admin')
        or (not f.restricted and exists (select 1 from my_role))
    end
$$;

create or replace function is_owned_agent(p_principal uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from principals where id = p_principal and kind::text = 'agent' and owner_kind::text = 'user')
$$;

revoke execute on function access_level(uuid, uuid[], text, uuid, text, boolean), node_access(uuid), can_write(uuid),
  can_manage(uuid), readable_node_ids(), is_owned_agent(uuid) from public;
grant execute on function access_level(uuid, uuid[], text, uuid, text, boolean), node_access(uuid), can_write(uuid),
  can_manage(uuid), readable_node_ids(), is_owned_agent(uuid) to onebrain_app;

-- One policy per table, named as 01 named it (deletes are narrowed apart, below). nodes: readable by
-- the set, or (a row this statement inserts) by the same rules applied to the row. Written:
-- node_access(id) is the stored row's level on an update and null on an insert, so the coalesce asks
-- for write on the parent (null = root). A private row is the caller's own, under their own me/
-- folder, or me itself at the root, which any member may create (a viewer too).
select onebrain_deploy.policy('nodes', 'nodes_app', $ddl$
create policy nodes_app on nodes for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (id = any ((select readable_node_ids())::uuid[])
         or access_level(id, ancestors, visibility::text, owner_principal_id, access::text, deleted_at is not null) is not null))
  with check (
    workspace_id = (select app_workspace_id())
    and (visibility::text <> 'private' or owner_principal_id = app_acts_as())
    and case when visibility::text = 'private' and parent_id is null
             then node_access(null::uuid) is not null
             else coalesce(node_access(id), node_access(parent_id)) in ('edit', 'manage') end)
$ddl$);

do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  -- Rows that hang off one node: read with the node, written with write on it.
  foreach t in array array['file_versions', 'skill_versions', 'improvements'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for all to onebrain_app using (%s and node_id = any ((select readable_node_ids())::uuid[])) with check (%s and can_write(node_id))', t || '_app', t, wall, wall));
  end loop;

  -- Rows in a folder, or private to the person the caller acts for.
  foreach t in array array['memories', 'source_items'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for all to onebrain_app using (%s and (folder_node_id = any ((select readable_node_ids())::uuid[]) or (folder_node_id is null and owner_principal_id = app_acts_as()))) with check (%s and (case when folder_node_id is null then owner_principal_id = app_acts_as() else can_write(folder_node_id) end))', t || '_app', t, wall, wall));
  end loop;

  -- Search rows: read only for the API; the worker writes them under its own policy.
  foreach t in array array['chunks', 'chunk_embeddings'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for select to onebrain_app using (%s and (node_id = any ((select readable_node_ids())::uuid[]) or (node_id is null and owner_principal_id = app_acts_as())))', t || '_app', t, wall));
  end loop;
end $$;

-- grants: visible with their node, written only by a manager, never given to an owned agent.
select onebrain_deploy.policy('grants', 'grants_app', $ddl$
create policy grants_app on grants for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and node_id = any ((select readable_node_ids())::uuid[]))
  with check (workspace_id = (select app_workspace_id()) and can_manage(node_id) and not is_owned_agent(grantee_id))
$ddl$);

-- Versions are immutable, and the app never deletes improvements, memories or source items.
-- A cascade or a definer function runs as the owner, which these revokes do not touch.
revoke update, delete on file_versions, skill_versions from onebrain_app;
revoke delete on improvements, memories, source_items from onebrain_app;

-- The triggers below are backstops behind the domain's own checks. Each acts only when current_user
-- is onebrain_app, so a cascade or a definer function (both run as onebrain_owner) and the worker
-- pass; none is a definer function, or current_user would always be the owner. The nested if keeps
-- can_manage and can_write, which only onebrain_app may execute, from running for another role.
-- They refuse with OB403, which the API answers as 403 forbidden.

-- A node or a grant is deleted only with manage on its node (tg_argv[0] names that column).
create or replace function refuse_unmanaged_delete() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if not can_manage((to_jsonb(old) ->> tg_argv[0])::uuid) then
      raise exception 'deleting this needs manage' using errcode = 'OB403';
    end if;
  end if;
  return old;
end $$;
select onebrain_deploy.trigger('nodes', 'nodes_manage_delete', $ddl$
create trigger nodes_manage_delete before delete on nodes for each row execute function refuse_unmanaged_delete('id')
$ddl$);
select onebrain_deploy.trigger('grants', 'grants_manage_delete', $ddl$
create trigger grants_manage_delete before delete on grants for each row execute function refuse_unmanaged_delete('node_id')
$ddl$);

-- A grant's role is the only thing an update may change, and only with manage on its node. The
-- policy's with check sees only the new row, so without this a caller who reads a grant could move it
-- onto a node they manage, taking access away where they may not.
create or replace function refuse_grant_move() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if (to_jsonb(new) - 'role') is distinct from (to_jsonb(old) - 'role') then
      raise exception 'only a grant''s role can change' using errcode = 'OB403';
    end if;
    if not can_manage(old.node_id) then
      raise exception 'changing this grant needs manage' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('grants', 'grants_role_only', $ddl$
create trigger grants_role_only before update on grants for each row execute function refuse_grant_move()
$ddl$);

-- A folder's flags change only with manage, and so does where a node sits: moving it out from under
-- a restricted folder would open it to everyone.
create or replace function nodes_guard_flags() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if (new.access is distinct from old.access or new.write_policy is distinct from old.write_policy
        or new.visibility is distinct from old.visibility or new.parent_id is distinct from old.parent_id
        or new.ancestors is distinct from old.ancestors or new.path is distinct from old.path)
       and not can_manage(old.id) then
      raise exception 'changing a folder''s settings needs manage' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('nodes', 'nodes_guard_flags', $ddl$
create trigger nodes_guard_flags before update on nodes for each row execute function nodes_guard_flags()
$ddl$);

-- An update needs write on the row as it was. The policy's with check sees only the new row, so
-- without this a caller who may read a memory could move it into a folder they may write.
-- tg_argv[0] names the folder or node column; a row with no folder is private, seen only by its owner.
create or replace function refuse_unwritable_update() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if (to_jsonb(old) ->> tg_argv[0]) is not null and not can_write((to_jsonb(old) ->> tg_argv[0])::uuid) then
      raise exception 'changing this needs write access where it is' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('memories', 'memories_write_update', $ddl$
create trigger memories_write_update before update on memories for each row execute function refuse_unwritable_update('folder_node_id')
$ddl$);
select onebrain_deploy.trigger('source_items', 'source_items_write_update', $ddl$
create trigger source_items_write_update before update on source_items for each row execute function refuse_unwritable_update('folder_node_id')
$ddl$);
select onebrain_deploy.trigger('improvements', 'improvements_write_update', $ddl$
create trigger improvements_write_update before update on improvements for each row execute function refuse_unwritable_update('node_id')
$ddl$);

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function refuse_unmanaged_delete(), refuse_grant_move(), nodes_guard_flags(),
  refuse_unwritable_update() from public;
