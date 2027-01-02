-- The policies of the seven tables that DEV-37796 has look a row's node up in the sorted readable set,
-- word for word as they were before it (110, 250 and 300 of sql/ at 8714352dd; file_versions as 32's
-- loop stated it, file_blobs and node_meta as 103's). Each hashed the whole set. Run after the files of
-- sql/ it makes the database an older image's: readable-lookup.test.ts holds what every caller reads and
-- writes to these, readable-lookup-cost.test.ts (domain) how often a route works the set out, and
-- readable-deploy.test.ts deploys over them.
select onebrain_deploy.policy('file_versions', 'file_versions_app', $ddl$
create policy file_versions_app on file_versions for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and node_id in (select unnest((select readable_node_ids()))))
  with check (workspace_id = (select app_workspace_id()) and can_write(node_id))
$ddl$);

select onebrain_deploy.policy('file_blobs', 'file_blobs_app', $ddl$
create policy file_blobs_app on file_blobs for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and node_id in (select unnest((select readable_node_ids()))))
$ddl$);

select onebrain_deploy.policy('node_meta', 'node_meta_app', $ddl$
create policy node_meta_app on node_meta for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and node_id in (select unnest((select readable_node_ids()))))
$ddl$);

select onebrain_deploy.policy('usage_events', 'usage_events_app_insert', $ddl$
create policy usage_events_app_insert on usage_events for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and principal_id = (select app_principal_id())
              and ((item_kind = 'memory'
                    and exists (select 1 from memories m where m.id = usage_events.item_id))
                   or (item_kind <> 'memory'
                       and item_id in (select unnest((select readable_node_ids()))))))
$ddl$);

select onebrain_deploy.policy('item_usage', 'item_usage_app', $ddl$
create policy item_usage_app on item_usage for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and ((item_kind = 'memory'
               and exists (select 1 from memories m where m.id = item_usage.item_id))
              or (item_kind <> 'memory'
                  and item_id in (select unnest((select readable_node_ids()))))))
$ddl$);

select onebrain_deploy.policy('improvements', 'improvements_app', $ddl$
create policy improvements_app on improvements for all to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and node_id in (select unnest((select readable_node_ids())))
         and (private_to is null or private_to = (select app_acts_as()))
         and case
               -- In order, cheapest first: only the loop's own rows pay for a look at memories.
               when proposed_by is distinct from (select loop_agent_id()) then true
               -- Shared by its owner: every reader of the file, while every cited memory exists.
               when shared_by is not null then not cites_missing_memory(citations)
               else not exists (
                 select 1
                   from jsonb_array_elements(case when jsonb_typeof(citations) = 'array'
                                                  then citations else '[]'::jsonb end) as c
                  cross join lateral (
                    -- The case keeps the cast behind the pattern test, whatever order the
                    -- planner picks: a ref that is not an id is null here and finds nothing.
                    -- offset 0 keeps the cast in this subquery, out of the probe below.
                    select case
                             when c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                               then (c ->> 'ref')::uuid
                           end as id
                    offset 0) as cited
                  where c ->> 'kind' = 'memory'
                    and not exists (
                      -- offset 0 keeps this one probe of memories (workspace_id, id) per
                      -- citation: without it the planner may make it an anti join that reads
                      -- every memory the caller can see once per proposal.
                      select 1 from memories m
                       where m.workspace_id = (select app_workspace_id())
                         and m.id = cited.id
                      offset 0))
             end)
  with check (workspace_id = (select app_workspace_id())
              and can_write(node_id)
              and (private_to is null or private_to = (select app_acts_as())))
$ddl$);

select onebrain_deploy.policy('memory_targets', 'memory_targets_app', $ddl$
create policy memory_targets_app on memory_targets for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m where m.id = memory_targets.memory_id)
         and node_id in (select unnest((select readable_node_ids()))))
$ddl$);
