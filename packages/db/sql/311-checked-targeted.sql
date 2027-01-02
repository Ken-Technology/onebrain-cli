-- memories_checked_targeted_idx: the tick's grouping pool's second way in (untargetedMemories in
-- packages/domain/src/loop/cluster.ts, for the new-file and new-skill steps, DEV-17070). The tick
-- takes a memory made since the loop's first switch-on (memories_targeted_idx and
-- memories_targeted_skills_idx, 302-loop-reads.sql) or made before it and checked since then
-- (verified_at): the first pass skips an older one that waits for its check. This walk reads only
-- those checked since the switch-on, and leaves out the ones made since inside the index
-- (created_at), so it never reads the older memories the first pass took.
--
-- This folder runs inside one transaction on every migrate, so an index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. On a large memories table
-- build it first with the admin connection, then migrate:
--   create index concurrently if not exists memories_checked_targeted_idx
--     on memories (workspace_id, verified_at, created_at)
--     where targeted_at is not null and verified_at is not null
--       and status in ('unreviewed', 'accepted');
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

select onebrain_deploy.index($ddl$
create index if not exists memories_checked_targeted_idx
  on memories (workspace_id, verified_at, created_at)
  where targeted_at is not null and verified_at is not null and status in ('unreviewed', 'accepted')
$ddl$);
