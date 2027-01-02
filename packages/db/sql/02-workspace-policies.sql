-- Row-level security on every table, and the workspace wall for both app roles. Later files
-- replace a policy by stating it again under the same name (<table>_app), through
-- onebrain_deploy.policy (00-deploy-helpers.sql). A file that narrows what a role may write must
-- replace the policy, not add one: permissive policies add up.
do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';  -- (select ...) runs once per statement
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    perform onebrain_deploy.row_security(t);
  end loop;

  foreach t in array array[
    'workspace_members', 'groups', 'group_members', 'agent_keys', 'nodes', 'file_versions',
    'skill_versions', 'grants', 'source_items', 'memories', 'improvements', 'chunks',
    'chunk_embeddings', 'workspace_keys', 'audit_events'
  ] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for all to onebrain_app using (%s) with check (%s)', t || '_app', t, wall, wall));
    perform onebrain_deploy.policy(t, t || '_worker', format('create policy %I on %I for all to onebrain_worker using (%s) with check (%s)', t || '_worker', t, wall, wall));
  end loop;
end $$;

-- A workspace key is only ever read or added by a request or a job. Changing its state or its
-- wrapped key is the revoke, which goes through a definer function (task 17), so no request can
-- undo a revoke.
revoke update, delete, truncate on workspace_keys from onebrain_app, onebrain_worker;

-- Global tables: onebrain_app may only read, and only what belongs to the caller. These run
-- under withUser too, where no workspace is set, so they never call app_workspace_id().
select onebrain_deploy.policy('organization_members', 'organization_members_app', $ddl$
create policy organization_members_app on organization_members for select to onebrain_app
  using (principal_id = app_acts_as())
$ddl$);

select onebrain_deploy.policy('organizations', 'organizations_app', $ddl$
create policy organizations_app on organizations for select to onebrain_app
  using (id in (select organization_id from organization_members))
$ddl$);

-- The workspaces the current principal belongs to: a person's memberships, or an agent's own
-- workspace. A definer function, because the memberships are in other workspaces' rows.
create or replace function my_workspace_ids() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select m.workspace_id from workspace_members m where m.principal_id = app_principal_id()
  union
  select p.workspace_id from principals p
   where p.id = app_principal_id() and p.kind = 'agent' and p.deleted_at is null
     and p.workspace_id is not null
$$;
revoke execute on function my_workspace_ids() from public;
grant execute on function my_workspace_ids() to onebrain_app;

-- Inside a workspace (withPrincipal) only that workspace; outside one (withUser) every workspace
-- the principal belongs to. The case reads the raw setting, so app_workspace_id() never raises.
select onebrain_deploy.policy('workspaces', 'workspaces_app', $ddl$
create policy workspaces_app on workspaces for select to onebrain_app
  using (
    case
      when nullif(current_setting('app.workspace_id', true), '') is null
        then id in (select my_workspace_ids())
      else id = app_workspace_id()
    end
  )
$ddl$);

select onebrain_deploy.policy('workspaces', 'workspaces_worker', $ddl$
create policy workspaces_worker on workspaces for select to onebrain_worker
  using (id = nullif(current_setting('app.workspace_id', true), '')::uuid)
$ddl$);

-- Its own principal, the person it acts for, and the members and agents of the current workspace.
-- The case keeps the workspace_members lookup from running when no workspace is set.
select onebrain_deploy.policy('principals', 'principals_app', $ddl$
create policy principals_app on principals for select to onebrain_app
  using (
    id = app_principal_id()
    or id = app_acts_as()
    or case
      when nullif(current_setting('app.workspace_id', true), '') is null then false
      else workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
        or id in (select principal_id from workspace_members)
    end
  )
$ddl$);
