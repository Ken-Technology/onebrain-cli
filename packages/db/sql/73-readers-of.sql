-- Who can read a node, as a set, and the rule the loop builds on it: what a memory may feed.
-- The rules are 30-access.sql's readable_node_ids(), turned around: there "which nodes for this
-- caller", here "which principals for this node". packages/domain/test/loop/readers-of.test.ts
-- holds the two to each other on a fixture tree; change neither without the other.
--
-- A reader is a principal that can open a transaction on the workspace as itself: a person who is
-- a member, or a workspace-owned agent, which reads only through grants. An agent owned by a
-- person reads as that person and is never listed. Sign-in refuses a removed member and a deleted
-- principal before any policy runs; nothing signs in here, so the candidates check both.
--
-- Definer functions: the loop's role may not read grants, groups or members. They answer for the
-- current workspace only, the same whoever asks, with ids and booleans. They never raise to
-- refuse: a node of another workspace, a deleted node and an unknown id give an empty array or
-- false. Safe to run again.

-- The workspace is `(select app_workspace_id())`, as in core's policies: evaluated once, and an
-- index condition on every table. principals is global, so a join filter would scan all of it.
create or replace function readers_of(p_node uuid) returns uuid[]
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
  granted as (  -- every principal a grant on the node or an ancestor reaches, itself or through a group
    select g.grantee_id as principal_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    where g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'principal'
    union
    select gm.principal_id
    from facts f
    join grants g on g.node_id = any (f.chain)
    join group_members gm on gm.workspace_id = g.workspace_id and gm.group_id = g.grantee_id
    where g.workspace_id = (select app_workspace_id()) and g.grantee_kind::text = 'group'
  ),
  candidates as (  -- who can open a transaction here as themselves, with the role the policy sees
    select m.principal_id as id, m.role::text as role
    from workspace_members m
    join principals p on p.id = m.principal_id
    where m.workspace_id = (select app_workspace_id()) and p.kind::text = 'user' and p.deleted_at is null
    union all
    -- A workspace-owned agent reads through grants: no API makes it a member. The policy would
    -- count a member row all the same, so this does too.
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
        or (c.role is not null and not f.restricted)
    end
$$;

-- Whether a memory in a place may feed a proposal for p_target: every reader of the target already
-- reads the memory. The place is the memory's own columns. With a folder, the folder decides, as
-- the memories_app policy does: the target's readers must all read the folder. With no folder the
-- memory is private to p_owner. A private place (no folder, or a folder under me/) feeds only
-- private nodes of the same owner, never a shared one, whoever reads it today. A target nobody
-- reads feeds from nothing: an empty set would pass every subset test.
create or replace function may_feed(p_folder uuid, p_owner uuid, p_target uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with target as (
    select readers_of(p_target) as readers,
           coalesce((select n.visibility::text = 'private' from nodes n
                      where n.id = p_target and n.workspace_id = app_workspace_id()), false) as is_private
  ),
  folder as (  -- a folder that is not here counts as private: it opens nothing
    select coalesce((select n.visibility::text = 'private' from nodes n
                      where n.id = p_folder and n.workspace_id = app_workspace_id()), true) as is_private
  )
  select coalesce(case
    when cardinality(t.readers) = 0 then false
    when p_folder is not null then
      t.readers <@ readers_of(p_folder) and (t.is_private or not f.is_private)
    when p_owner is not null then
      t.is_private and t.readers = array[p_owner]
    else false
  end, false)
  from target t
  cross join folder f
$$;

-- Whether one principal can read a node: the same rule, asked for one. Pass the person, never
-- their agent.
create or replace function owner_can_read(p_owner uuid, p_node uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(p_owner = any (readers_of(p_node)), false)
$$;

revoke execute on function readers_of(uuid), may_feed(uuid, uuid, uuid), owner_can_read(uuid, uuid) from public;
grant execute on function readers_of(uuid), may_feed(uuid, uuid, uuid), owner_can_read(uuid, uuid)
  to onebrain_loop, onebrain_app;
