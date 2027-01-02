-- DEV-32612: who reads a source while the workspace has an access rule. Safe to run again.
--
-- A captured session holds everything that was said in it, also what a rule hides, and nothing checks
-- the session itself against the rules. So with an active rule a source in a shared folder shows only
-- to the person it was captured for (captured_by) and, for a session or an upload, to the workspace's
-- admins: people, never an agent. A save (agent_save, import) holds a memory's exact text, which a
-- rule may keep from an admin too, so it shows to its own person alone. One that names nobody shows to
-- the admins, or to no one when it is a save. With no active rule the folder decides, as before, also
-- again once the last rule is removed: no row is written either way.
--
-- As 371-access-keys.sql says of the keys: never roll back past this file once a rule is active.

-- source_items_app as 32-access-fast.sql states it, with one more condition in using. Both functions
-- are in a (select ...), so each runs at most once a statement. The with check stays as it was.
-- 377-agent-person-keys.sql replaces it and the function below, with a team agent's person in them.
select onebrain_deploy.policy('source_items', 'source_items_app', $ddl$
create policy source_items_app on source_items for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (folder_node_id in (select unnest((select readable_node_ids())))
         or (folder_node_id is null and owner_principal_id = app_acts_as()))
    and (folder_node_id is null
         or not (select access_rules_active())
         or captured_by = app_acts_as()
         or (kind in ('session', 'upload') and (select access_rules_admin()))))
  with check (
    workspace_id = (select app_workspace_id())
    and (case when folder_node_id is null then owner_principal_id = app_acts_as()
              else can_write(folder_node_id) end))
$ddl$);

-- loop_sources_read as 101-loop-overview.sql states it, by the policy above: a definer bypasses
-- row-level security, so the policy's rule is written here again. A change to that policy changes
-- this function in the same pull request.
create or replace function loop_sources_read(p_from timestamptz, p_tz text)
returns table (day date, sources integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select (e.updated_at at time zone p_tz)::date, count(distinct e.source_item_id)::integer
    from extractions e
    join source_items si on si.workspace_id = e.workspace_id and si.id = e.source_item_id
   where e.workspace_id = app_workspace_id() and e.state = 'done' and e.updated_at >= p_from
     and (si.folder_node_id in (select unnest((select readable_node_ids())))
          or (si.folder_node_id is null and si.owner_principal_id = app_acts_as()))
     and (si.folder_node_id is null
          or not (select access_rules_active())
          or si.captured_by = app_acts_as()
          or (si.kind in ('session', 'upload') and (select access_rules_admin())))
   group by 1
$$;

revoke execute on function loop_sources_read(timestamptz, text) from public;
grant execute on function loop_sources_read(timestamptz, text) to onebrain_app;
