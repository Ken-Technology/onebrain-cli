-- The caller's facts on many nodes in one call: their own level on each, and whether the node or a
-- folder above it is restricted. The web app marks a restricted node, and a reader may hold a
-- grant on a file inside a restricted folder that row-level security hides from them, so a plain
-- query would answer false for exactly that file. A definer function, like readers_of
-- (73-readers-of.sql) and readable_node_ids (30-access.sql).
--
-- It answers for the current workspace only, and only for a node the caller may read: `level` is
-- node_access's answer, rule for rule (30-access.sql), and a node node_access answers null for
-- gets no row. So a hidden node, a deleted one, a node of another workspace and an unknown id all
-- look the same: absent. `restricted` counts a restricted folder the caller cannot see, and is
-- always false under me/, where access rules do not apply. It never raises for an id.
--
-- One call for a whole listing: asking node_access once per row cost milliseconds per child.
-- Every node is read by its primary key. The two `offset 0` keep the workspace condition out of
-- those reads: given it, the planner may walk the whole workspace once per asked node whenever it
-- underestimates the workspace (a database not analyzed yet, one large workspace among many
-- small), which took minutes for 3,000 children. Safe to run again.
create or replace function node_facts(p_ids uuid[])
returns table (id uuid, level text, restricted boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  with me as materialized (select app_workspace_id() as ws, app_acts_as() as who),
  my_role as materialized (  -- an editor's for an admin's board, as access_level reads it
    select board_role(m.role::text) as role from workspace_members m, me
    where m.workspace_id = me.ws and m.principal_id = me.who
  ),
  -- The caller's highest grant on each node that has one, their own or a group's. Read once.
  granted as materialized (
    select g.node_id, max(case g.role::text when 'manage' then 3 when 'edit' then 2 else 1 end) as level
    from grants g, me
    where g.workspace_id = me.ws
      and ((g.grantee_kind::text = 'principal' and g.grantee_id = me.who)
        or (g.grantee_kind::text = 'group' and g.grantee_id in (
              select gm.group_id from group_members gm where gm.workspace_id = me.ws and gm.principal_id = me.who)))
    group by g.node_id
  ),
  facts as (
    select n.id,
           n.visibility::text = 'private' as is_private,
           coalesce(n.owner_principal_id = me.who, false) as is_own,
           path.deleted, path.restricted, path.grant_level
    from me
    join lateral (select a.* from nodes a where a.id = any (p_ids) offset 0) as n
      on n.workspace_id = me.ws
    -- The node and every folder above it, as access_level reads them.
    cross join lateral (
      select bool_or(p.deleted_at is not null) as deleted,
             coalesce(bool_or(p.access::text = 'restricted'), false) as restricted,  -- a file's own access is null
             coalesce(max(g.level), 0) as grant_level
      from (select b.* from nodes b where b.id = any (n.ancestors || n.id) offset 0) as p
      left join granted g on g.node_id = p.id
      where p.workspace_id = me.ws
    ) as path
  )
  select f.id, l.level, f.restricted and not f.is_private
  from facts f
  left join my_role r on true
  cross join lateral (
    select case
      when f.deleted then null
      when f.is_private then
        case when f.is_own then 'manage' end  -- the owner's alone; grants and roles do not count
      when r.role = 'admin' or f.grant_level = 3 then 'manage'
      when f.grant_level = 2 or (r.role = 'editor' and not f.restricted) then 'edit'
      when f.grant_level = 1 or (r.role is not null and not f.restricted) then 'view'
    end as level
  ) as l
  where l.level is not null
$$;

revoke execute on function node_facts(uuid[]) from public;
grant execute on function node_facts(uuid[]) to onebrain_app;

-- The per-node function this replaced, on a database that ran this file before the change.
drop function if exists node_restricted(uuid);
