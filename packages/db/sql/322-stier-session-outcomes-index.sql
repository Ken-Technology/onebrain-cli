-- S-tier task 212 (DEV-17403): the tick's frequent look for sessions of the last 7 days with no
-- extraction row (packages/domain/src/loop/tick/queue-extractions.ts) reads through an index, not
-- through every source the workspace ever captured. The loop sets source_items.outcomes_at when it
-- has read a session's first window, so the index holds the few sessions that still wait. Safe to
-- run again.
--
-- This folder runs inside one transaction on every migrate, so the first build holds a SHARE lock
-- on source_items: reads go on, captures wait. On a large table, run this first with the admin
-- connection, then migrate:
--   create index concurrently if not exists source_items_outcomes_due_idx on source_items
--     (workspace_id, created_at) where kind = 'session' and outcomes_at is null;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.
select onebrain_deploy.index($ddl$
create index if not exists source_items_outcomes_due_idx on source_items (workspace_id, created_at)
  where kind = 'session' and outcomes_at is null
$ddl$);
