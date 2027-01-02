-- A workspace's memories by time, newest first (DEV-16062). GET memories pages through it
-- (packages/domain/src/memories/list.ts, its cursor a range in it), Home counts the memories of
-- the last 7 days (loop/overview.ts) and of each day (loop/activity.ts) from it, the brief reads
-- its recent decisions and its newest live memories from it (brief/brief.ts), and
-- loop_status_counts (84-loop-status.sql) counts the loop's memories since a date. Without it each
-- sorted or scanned every memory of the workspace: on a million memories 1.3 s a page, 0.85 s each
-- Home poll, 0.7 s the brief's decisions. A memory insert adds one entry.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. The first build holds a
-- SHARE lock on memories: reads go on, every memory write waits. On a large table, run this first
-- with the admin connection, then migrate:
--   create index concurrently if not exists memories_created_idx on memories
--     (workspace_id, created_at desc, id desc);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.
select onebrain_deploy.index($ddl$
create index if not exists memories_created_idx on memories (workspace_id, created_at desc, id desc)
$ddl$);
