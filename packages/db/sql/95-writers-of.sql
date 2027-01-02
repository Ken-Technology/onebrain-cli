-- Who can write a node, as a set: the rule the loop's direct apply builds on. A loop proposal is
-- applied with no person looking only when everyone who may write the place of each memory it
-- cites may also write the file (packages/domain/src/loop/propose/direct.ts). Otherwise a person
-- who writes an open folder could change a file in a folder they may not write, by saying it in a
-- session: 73-readers-of.sql's may_feed compares readers only.
--
-- The rules are 30-access.sql's can_write (access_level's 'edit' and 'manage'), turned around the
-- way readers_of turns readable_node_ids() around: there "may this caller write the node", here
-- "which principals may". packages/domain/test/loop/writers-of.test.ts holds the two to each other
-- on a fixture tree; change neither without the other.
--
-- A writer is a principal that can open a transaction on the workspace as itself, as in
-- readers_of: a person who is a member, or a workspace-owned agent, which writes only through
-- grants. An agent owned by a person writes as that person and is never listed. A key's scopes and
-- path prefix narrow what one key may do and are not counted: they are not who may write.
--
-- A definer function: the loop's role may not read grants, groups or members. It answers for the
-- current workspace only, the same whoever asks, with ids. It never raises to refuse: a node of
-- another workspace, a deleted node, an unknown id and null give an empty array (can_write(null)
-- is the workspace root; no memory and no file sits there). Safe to run again.
create or replace function writers_of(p_node uuid) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with facts as (  -- one row for a node of this workspace, none otherwise
    select n.visibility::text = 'private' as is_private,
           n.owner_principal_id as owner_id,
           n.ancestors || n.id as chain,
           bool_or(p.deleted_at is not null) as deleted,
           coalesce(bool_or(p.access::text = 'restricted'), false) as restricted  -- a file's own access is null
    from nodes n
    join nodes p on p.workspace_id = n.workspace_id and p.id = any (n.ancestors || n.id)
    where n.id = p_node and n.workspace_id = (select app_workspace_id())
    group by n.id, n.visibility, n.owner_principal_id, n.ancestors
  ),
  granted as (  -- every principal a grant of edit or manage on the node or an ancestor reaches
    select g.grantee_id as principal_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    where g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'principal'
      and g.role::text in ('edit', 'manage')
    union
    select gm.principal_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    join group_members gm on gm.workspace_id = g.workspace_id and gm.group_id = g.grantee_id
    where g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'group'
      and g.role::text in ('edit', 'manage')
  ),
  candidates as (  -- readers_of's: who can open a transaction here as themselves, with their role
    select m.principal_id as id, m.role::text as role
    from workspace_members m
    join principals p on p.id = m.principal_id
    where m.workspace_id = (select app_workspace_id()) and p.kind::text = 'user' and p.deleted_at is null
    union all
    select a.id, m.role::text
    from principals a
    left join workspace_members m on m.workspace_id = a.workspace_id and m.principal_id = a.id
    where a.workspace_id = (select app_workspace_id()) and a.kind::text = 'agent'
      and a.owner_kind::text = 'workspace' and a.deleted_at is null
  )
  select coalesce(array_agg(c.id order by c.id), '{}'::uuid[])
  from candidates c
  cross join facts f
  where not f.deleted
    and case
      when f.is_private then c.id = f.owner_id  -- under me/: the owner only; roles and grants do not count
      else c.id in (select principal_id from granted)
        or coalesce(c.role = 'admin', false)
        or (coalesce(c.role = 'editor', false) and not f.restricted)
    end
$$;

revoke execute on function writers_of(uuid) from public;
grant execute on function writers_of(uuid) to onebrain_loop, onebrain_app;
