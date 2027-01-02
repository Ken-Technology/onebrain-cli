-- Whether a write to a node is reviewed. A definer function, so the answer never depends on who
-- asks: a folder the caller cannot see still counts. The nearest folder or skill (the node itself
-- included) whose own policy is review or direct decides; inherit passes to its parent; the root's
-- policy is review. It reads the node's stored ancestors inside the current workspace only and
-- returns only the policy word: review for a node that is not in the current workspace, so it
-- tells nothing about one. Safe to run again.
create or replace function effective_write_policy(p_node_id uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select a.write_policy::text
      from nodes n
      join nodes a on a.workspace_id = n.workspace_id and (a.id = n.id or a.id = any (n.ancestors))
     where n.id = p_node_id and n.workspace_id = app_workspace_id()
       and a.kind::text in ('folder', 'skill') and a.write_policy::text in ('review', 'direct')
     order by length(a.path) desc  -- a deeper path is longer than its ancestor's: nearest first
     limit 1), 'review')
$$;

revoke execute on function effective_write_policy(uuid) from public;
grant execute on function effective_write_policy(uuid) to onebrain_app;
