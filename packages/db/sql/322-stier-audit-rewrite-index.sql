-- S-tier task 210 (DEV-17401): restore's walks over the dream time step's rewrites read an index.
--
-- Every restore (packages/domain/src/memories/restore.ts), the web app's archive restores too,
-- follows the memory.rewrite events whose detail names the memory it restores as the one they
-- supersede, then each rewrite's own, to retire the rewrites the step wrote from it (task 200). An
-- agent's restore of a retired memory follows the same events to what its rewrites led into (task
-- 189). Both read audit_events by workspace, action and detail->>'supersedes', which no index
-- covered: on a workspace with a million audit rows each step of the walk could read its whole
-- log. The index is partial: rewrites are a small share of the log.
-- packages/db/test/audit-rewrite-index.test.ts checks that both walks use it.
--
-- This folder runs inside one transaction on every migrate, so the first build holds a SHARE lock
-- on audit_events: reads go on, audited writes wait. On a large table, run this first with the
-- admin connection, then migrate:
--   create index concurrently if not exists audit_events_rewrite_supersedes_idx on audit_events
--     (workspace_id, (detail->>'supersedes')) where action = 'memory.rewrite';
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists audit_events_rewrite_supersedes_idx on audit_events
  (workspace_id, (detail->>'supersedes')) where action = 'memory.rewrite'
$ddl$);
