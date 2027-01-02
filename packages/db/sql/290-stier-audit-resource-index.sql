-- S-tier task 113: the audit lookups by resource that the dream and restore make read an index.
--
-- settled_before (275-stier-settled-before.sql), which settlePair calls in its locked transaction
-- (packages/domain/src/dream/steps/contradictions.ts), looks for memory.settle events on either
-- memory of a pair, and restore (packages/domain/src/memories/restore.ts) for the last
-- memory.forget event on the memory it restores. Both read audit_events by workspace and
-- resource_id, which had no index: on a workspace with a million audit rows each call scanned its
-- log, the settle while holding two memory locks. The index is partial: those two actions are a
-- small share of the log.
-- packages/db/test/audit-resource-index.test.ts checks that both lookups use it. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists audit_events_settle_forget_idx on audit_events (workspace_id, resource_id)
  where action in ('memory.settle', 'memory.forget')
$ddl$);
