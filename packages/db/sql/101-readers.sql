-- Who reads a node, with the level each reader has and the grants that reach them: the set is
-- readers_of (73-readers-of.sql), the level is the rule of access_level (30-access.sql), asked
-- for every reader at once. packages/domain/test/access/readers.test.ts holds the level to
-- node_access for every reader that can sign in: change none of the three without the others.
--
-- Definer: it reads members, groups and grants of other principals. Who may ask: a caller with
-- manage on the node (can_manage). For anyone else, for a node of another workspace, a deleted
-- node and an unknown id it returns no row. It never raises. Safe to run again.
--
-- via_role is the member role when the role itself reaches the node: admin on any shared node,
-- editor and viewer only when no folder on the way down is restricted. Null otherwise and under me/.
-- reaching lists every grant on the node or above it that reaches the reader, the deepest first.
create or replace function readers_explained(p_node uuid)
returns table (reader_id uuid, level text, via_role text, reaching jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  with facts as (  -- one row for a node of this workspace that the caller manages, none otherwise
    select n.visibility::text = 'private' as is_private,
           n.ancestors || n.id as chain,
           coalesce(bool_or(p.access::text = 'restricted'), false) as restricted  -- a file's own access is null
    from nodes n
    join nodes p on p.workspace_id = n.workspace_id and p.id = any (n.ancestors || n.id)
    where n.id = p_node and n.workspace_id = (select app_workspace_id())
      and (select can_manage(p_node))
    group by n.id, n.visibility, n.ancestors
  ),
  readers as (
    select r.id,
           (select m.role::text from workspace_members m
             where m.workspace_id = (select app_workspace_id()) and m.principal_id = r.id) as role
    from facts f
    cross join lateral unnest(readers_of(p_node)) as r(id)
  ),
  reach as (  -- each grant on the way down, once per principal it reaches, itself or through a group
    select g.grantee_id as principal_id, g.id as grant_id, g.node_id, g.role::text as role,
           null::uuid as group_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    where not f.is_private
      and g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'principal'
    union all
    select gm.principal_id, g.id, g.node_id, g.role::text, g.grantee_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    join group_members gm on gm.workspace_id = g.workspace_id and gm.group_id = g.grantee_id
    where not f.is_private
      and g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'group'
  ),
  reached as (
    select x.principal_id,
           max(case x.role when 'manage' then 3 when 'edit' then 2 else 1 end) as grant_level,
           jsonb_agg(jsonb_build_object('nodeId', x.node_id, 'role', x.role, 'groupId', x.group_id)
                     order by array_position(f.chain, x.node_id) desc, x.grant_id) as reaching
    from reach x
    cross join facts f
    group by x.principal_id
  )
  select r.id,
         case
           when f.is_private then 'manage'  -- readers_of lists the owner alone
           when r.role = 'admin' or coalesce(g.grant_level, 0) = 3 then 'manage'
           when coalesce(g.grant_level, 0) = 2 or (r.role = 'editor' and not f.restricted) then 'edit'
           else 'view'
         end,
         case
           when f.is_private then null
           when r.role = 'admin' or not f.restricted then r.role
         end,
         coalesce(g.reaching, '[]'::jsonb)
  from readers r
  cross join facts f
  left join reached g on g.principal_id = r.id
  order by r.id
$$;

revoke execute on function readers_explained(uuid) from public;
grant execute on function readers_explained(uuid) to onebrain_app;
