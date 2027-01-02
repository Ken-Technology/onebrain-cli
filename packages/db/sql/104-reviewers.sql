-- Web wiring, Stage 3, task 70 (DEV-11994): who reviews a file, a folder or a skill.
--
-- A folder's manager names reviewers on it (folder_reviewers, 103-stage3-tables.sql): people and
-- groups. The reviewers of a node are the entries of the nearest folder at or above it that has
-- any; folders further up are not added. When a file has reviewers, only they or a workspace admin
-- accept an improvement on it (packages/domain/src/improvements/policy.ts).
--
-- An entry counts when its person is a live user who is still a member of the workspace, or its
-- group still exists: principal_id and group_id carry no foreign key, so an entry can outlive
-- either, and then it neither shows nor counts. removeMember and leave_workspace delete a person's
-- entries too (on deleted folders as well; packages/domain/src/identity/members.ts,
-- 101-members.sql), so adding them back does not make them a reviewer again. A group with no members counts: its entry is one row here with person_id null.
--
-- A definer function, because the rule must be the same whoever asks, as effective_write_policy
-- (31-review-policy.sql) is. A reader may hold a grant on one file inside a restricted folder
-- they cannot see: under row-level security that folder's entries would be hidden from them and
-- the file would look as if it had no reviewers. It answers for the current workspace, and only
-- for a node the caller can read (node_facts, 101-node-restricted.sql): a hidden node, a deleted
-- one, another workspace's and an unknown id all get no row. Nothing under me/ has reviewers.
-- The folder path it returns is a prefix of the asked node's own path.
--
-- One call for many nodes: GET improvements asks for a page of up to 200 files at once, on every
-- call, and most workspaces have no reviewers at all. So the order is: the folders that have an
-- entry (a handful in a workspace), then the asked nodes that sit at or under one of them, and
-- only for those node_facts, which costs the most. A page with no reviewed folder above any of its
-- files reads folder_reviewers by its workspace index and the asked nodes by primary key, and no
-- more. The `offset 0` keep the workspace condition out of the reads of nodes, as in node_facts:
-- given it, the planner may walk the whole workspace when it underestimates it.
-- Never raises for an id. Safe to run again: the drop is for a database that ran an earlier
-- version with other columns, which create or replace cannot change.
drop function if exists reviewers_of(uuid[]);

create function reviewers_of(p_nodes uuid[])
returns table (node_id uuid, folder_id uuid, folder_path text, entry_id uuid,
               principal_id uuid, group_id uuid, group_name text,
               person_id uuid, person_name text, added_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  with me as materialized (select app_workspace_id() as ws),
  -- Every entry of the workspace that counts.
  entries as materialized (
    select r.id, r.node_id, r.principal_id, r.group_id, r.created_at, g.name as group_name
      from folder_reviewers r
      join me on r.workspace_id = me.ws
      left join principals p on p.id = r.principal_id and p.kind::text = 'user'
                            and p.deleted_at is null
                            and exists (select 1 from workspace_members wm
                                         where wm.workspace_id = r.workspace_id
                                           and wm.principal_id = r.principal_id)
      left join groups g on g.workspace_id = r.workspace_id and g.id = r.group_id
     where p.id is not null or g.id is not null
  ),
  -- The folders and skills those entries sit on, each read by its primary key.
  reviewed as materialized (
    select d.id, d.path, cardinality(d.ancestors) as depth
      from (select distinct e.node_id from entries e) x
      join lateral (select b.* from nodes b where b.id = x.node_id offset 0) d
        on d.workspace_id = (select me.ws from me) and d.kind::text <> 'file'
  ),
  -- The asked nodes with one of those at or above them. Nothing under me/ has reviewers.
  under as materialized (
    select n.id, n.ancestors || n.id as chain
      from (select a.* from nodes a where a.id = any (p_nodes) offset 0) n
     where n.workspace_id = (select me.ws from me) and n.visibility::text = 'workspace'
       and exists (select 1 from reviewed v where v.id = any (n.ancestors || n.id))
  ),
  -- Of those, the ones the caller can read: node_facts gives no row for any other.
  asked as materialized (
    select u.id, u.chain
      from under u
      join node_facts(array(select u2.id from under u2)) f on f.id = u.id
  ),
  nearest as (  -- the deepest of the chain that has an entry
    select distinct on (a.id) a.id as node_id, v.id as folder_id, v.path as folder_path
      from asked a
      join reviewed v on v.id = any (a.chain)
     order by a.id, v.depth desc
  )
  select x.node_id, x.folder_id, x.folder_path::text, e.id, e.principal_id, e.group_id,
         e.group_name::text, who.id, who.display_name::text, e.created_at
    from nearest x
    join entries e on e.node_id = x.folder_id
    -- The entry's person, or each member of its group: live users only. A group nobody is in
    -- keeps its one row, with no person.
    left join lateral (
      select p.id, p.display_name
        from (select e.principal_id as id
              union all
              select gm.principal_id
                from group_members gm
               where gm.workspace_id = (select me.ws from me) and gm.group_id = e.group_id) m
        join principals p on p.id = m.id
       where p.kind::text = 'user' and p.deleted_at is null
    ) who on true
$$;

revoke execute on function reviewers_of(uuid[]) from public;
grant execute on function reviewers_of(uuid[]) to onebrain_app;
