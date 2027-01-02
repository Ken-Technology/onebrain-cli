-- S-tier task 214 (DEV-17407): an agent's restore of a retired memory reads an index for its merges.
--
-- An agent's restore of a retired memory (packages/domain/src/memories/restore.ts) follows what
-- the memory's merges and rewrites led into (task 189): at each step the latest memory.merge event
-- on the memory, and the latest memory.rewrite that supersedes it (322-stier-audit-rewrite-index),
-- then for each memory it reached the latest memory.forget or memory.restore on it. The merge and
-- the forget-or-restore lookups read audit_events by workspace, action and resource_id, and no
-- index covered them: 290's is partial on memory.settle and memory.forget, 284's on
-- memory.restore, and neither is implied by action = 'memory.merge' or by action in
-- ('memory.forget', 'memory.restore'). On a workspace with a million audit rows each step read its
-- whole log. This one index serves both, as its predicate is implied by each. It is partial:
-- merges, forgets and restores are a small share of the log.
-- packages/db/test/audit-merge-index.test.ts checks that both lookups use it.
--
-- This folder runs inside one transaction on every migrate, so the first build holds a SHARE lock
-- on audit_events: reads go on, audited writes wait. On a large table, run this first with the
-- admin connection, then migrate:
--   create index concurrently if not exists audit_events_restore_walk_idx on audit_events
--     (workspace_id, resource_id)
--     where action in ('memory.merge', 'memory.forget', 'memory.restore');
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists audit_events_restore_walk_idx on audit_events
  (workspace_id, resource_id) where action in ('memory.merge', 'memory.forget', 'memory.restore')
$ddl$);
