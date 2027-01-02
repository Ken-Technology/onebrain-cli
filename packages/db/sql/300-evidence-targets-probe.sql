-- DEV-16059: the API role's read policies on memory_evidence and memory_targets find each row's
-- memory by its id, through the index. Safe to run again.
--
-- 70-loop-tables.sql (memory_evidence_app) and 97-memory-targets-policy.sql (memory_targets_app)
-- wrote "memory_id in (select id from memories)". Postgres never turns a subquery in a policy
-- into a join, so that was one subplan reading every memory the caller can see. Once those passed
-- what work_mem lets a subplan hash (about 200,000 at 4 MB), each evidence or target row walked the
-- whole list again, spilled to disk: 2.2 s for the evidence and
-- target counts of 20 memories, 8 to 10 s for loadFactors on a page of 100 memories, and the graph
-- past the API's minute. Every list, get, search, brief, why and digest of memories reads these
-- two tables through loadFactors (packages/domain/src/salience/factors.ts).
--
-- Here each row asks the policy on memories for its one memory, as 110-stier-tables.sql does for
-- item_usage and memory_links: m.id is compared with the row's own column, which the primary key
-- takes. Who sees what does not change. The subquery still runs under memories_app
-- (32-access-fast.sql), so a private memory's rows show to its owner alone and a folder's rows to
-- those who read the folder; memory_targets keeps 97's check that the caller reads the target's
-- node too. memory_evidence_app_insert (110) is another policy and stays as it is.
-- packages/domain/test/loop/memory-probes.test.ts checks the plan and who sees what.
select onebrain_deploy.policy('memory_evidence', 'memory_evidence_app', $ddl$
create policy memory_evidence_app on memory_evidence for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m where m.id = memory_evidence.memory_id))
$ddl$);

select onebrain_deploy.policy('memory_targets', 'memory_targets_app', $ddl$
create policy memory_targets_app on memory_targets for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m where m.id = memory_targets.memory_id)
         and case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id
                  then true else false end)
$ddl$);
