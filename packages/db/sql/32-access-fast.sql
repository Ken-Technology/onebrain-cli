-- The content policies of 30-access.sql, with one change: membership in the caller's readable nodes
-- is `x in (select unnest((select readable_node_ids())))` instead of `x = any ((select
-- readable_node_ids())::uuid[])`. Every other clause is 30's, word for word.
--
-- Why: `= any(array)` scans the whole array for every row, and the planner cannot estimate it, so it
-- guesses a handful of rows and picks nested loops. On a workspace of 20,000 nodes and 199,000
-- chunks, half of them restricted, a member's full-text search took 121 s and a vector search 37 s
-- (the vector search never used its HNSW index). `in (subquery)` is a hashed SubPlan: the set is
-- hashed once per statement and each row is one lookup; the estimate is then realistic, so the plans
-- use hash joins and the HNSW index: 2.0 s and 0.9 s. The inner `(select ...)` keeps the function an
-- InitPlan: a bare `unnest(readable_node_ids())` is evaluated once more at plan time, by unnest's row
-- estimate, which costs as much again. Measured in task 33 (AMEM-14).

select onebrain_deploy.policy('nodes', 'nodes_app', $ddl$
create policy nodes_app on nodes for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (id in (select unnest((select readable_node_ids())))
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
  readable constant text := 'in (select unnest((select readable_node_ids())))';
begin
  foreach t in array array['skill_versions', 'improvements'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for all to onebrain_app using (%s and node_id %s) with check (%s and can_write(node_id))', t || '_app', t, wall, readable, wall));
  end loop;

  foreach t in array array['memories', 'source_items'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for all to onebrain_app using (%s and (folder_node_id %s or (folder_node_id is null and owner_principal_id = app_acts_as()))) with check (%s and (case when folder_node_id is null then owner_principal_id = app_acts_as() else can_write(folder_node_id) end))', t || '_app', t, wall, readable, wall));
  end loop;

  -- Asked for by halves in the sorted set, not hashed: 102-readable-once.sql says why. chunks and
  -- chunk_embeddings ask as it says. So do six of the seven tables of DEV-37796 (103, 110, 250, 300), and
  -- file_versions asks for the set once: after a write to nodes nothing is kept (342), so each `(select
  -- readable_node_ids())` of a statement works the whole set out again, and undelete and the skill routes
  -- read file versions right then (domain/test/readable-lookup-cost.test.ts). offset 0 keeps the planner
  -- from writing the inner select out twice. It costs a subplan for each row, so the others do not: not
  -- improvements either, which one route reads behind such a write (a proposed new skill accepted: one
  -- time more), as lists and counts go through thousands of its rows.
  perform onebrain_deploy.policy('file_versions', 'file_versions_app', format('create policy file_versions_app on file_versions for all to onebrain_app using (%s and case when node_id = (select s.ids[width_bucket(node_id, s.ids)] from (select (select readable_node_ids()) as ids offset 0) s) then true else false end) with check (%s and can_write(node_id))', wall, wall));

  foreach t in array array['chunks', 'chunk_embeddings'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for select to onebrain_app using (%s and (case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id then true else false end or (node_id is null and owner_principal_id = app_acts_as())))', t || '_app', t, wall));
  end loop;
end $$;

select onebrain_deploy.policy('grants', 'grants_app', $ddl$
create policy grants_app on grants for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and node_id in (select unnest((select readable_node_ids()))))
  with check (workspace_id = (select app_workspace_id()) and can_manage(node_id) and not is_owned_agent(grantee_id))
$ddl$);
