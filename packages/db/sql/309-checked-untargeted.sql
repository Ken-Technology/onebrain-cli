-- memories_checked_untargeted_idx: the target search's second way in (findTargets in
-- packages/domain/src/loop/tick/find-targets.ts, DEV-16861). The tick takes a memory not looked at
-- yet that was made since the loop's first switch-on (memories_untargeted_idx, 74-loop-targets.sql)
-- or checked since then (verified_at): the first pass skips an older one that waits for its check.
-- With both indexes the read is a BitmapOr of two short ranges; with the first alone it would walk
-- every memory the first pass never looked at, oldest first, every tick.
--
-- This folder runs inside one transaction on every migrate, so an index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. On a large memories table
-- build it first with the admin connection, then migrate:
--   create index concurrently if not exists memories_checked_untargeted_idx
--     on memories (workspace_id, verified_at) where targeted_at is null and verified_at is not null;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

select onebrain_deploy.index($ddl$
create index if not exists memories_checked_untargeted_idx on memories (workspace_id, verified_at)
  where targeted_at is null and verified_at is not null
$ddl$);
