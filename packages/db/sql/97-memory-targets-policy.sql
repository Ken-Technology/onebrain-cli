-- A memory_targets row names a memory and the file or skill it bears on. 70-loop-tables.sql showed
-- the row with its memory alone, so a reader of a memory in an open folder saw the node ids of
-- files in folders they may not read. From here the caller must read both ends.
--
-- Replaces 70's policy of the same name: its rule, plus the node, written as 32-access-fast.sql
-- writes membership in the caller's readable nodes. memory_evidence keeps 70's policy: a quote has
-- no node. Safe to run again.
select onebrain_deploy.policy('memory_targets', 'memory_targets_app', $ddl$
create policy memory_targets_app on memory_targets for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and memory_id in (select id from memories)
         and node_id in (select unnest((select readable_node_ids()))))
$ddl$);
