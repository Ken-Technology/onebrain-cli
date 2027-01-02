-- Partial indexes for reads the loop and the verifier run many times an hour, each of which read
-- every memory of the workspace (DEV-16061). Each holds only live rows of one sort, so they stay
-- small next to memories.
--
-- The tick's grouping pool, newest first (untargetedMemories in packages/domain/src/loop/cluster.ts):
-- the read walks an index down from the newest and stops at its limit of 2,000, where it sorted
-- every targeted memory of the workspace with its vector, twice a tick.
--   memories_targeted_idx: every targeted live memory, for the new-file step and the first pass.
--   memories_targeted_skills_idx: the procedures and corrections alone (SKILL_KINDS in
--     packages/domain/src/loop/prompts/new-skill.ts), for the new-skill step. They are a small part
--     of the pool, so a walk of the first index to find 2,000 of them reads most of it.
--   memories_regroup_idx: the few memories the first pass held (regroup_at), which the tick takes
--     whatever their age, so the two walks above can stop at the loop's first switch-on.
-- The target search's own queue, those not yet looked at, is memories_untargeted_idx
-- (74-loop-targets.sql).
--
-- memories_verify_wait_idx: the verifier's drain (drain in packages/domain/src/verify/memory.ts),
-- oldest first: up to 5 rows still waiting after each answered check.
--
-- This folder runs inside one transaction on every migrate, so an index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. On a large memories table
-- the build here would hold a SHARE lock on memories (every save waits), so build them first with
-- the admin connection, one at a time, then migrate:
--   create index concurrently if not exists memories_targeted_idx
--     on memories (workspace_id, created_at desc, id desc)
--     where targeted_at is not null and status in ('unreviewed', 'accepted');
--   create index concurrently if not exists memories_targeted_skills_idx
--     on memories (workspace_id, created_at desc, id desc)
--     where targeted_at is not null and status in ('unreviewed', 'accepted')
--       and kind in ('procedure', 'correction');
--   create index concurrently if not exists memories_regroup_idx
--     on memories (workspace_id, created_at desc, id desc) where regroup_at is not null;
--   create index concurrently if not exists memories_verify_wait_idx
--     on memories (workspace_id, created_at, id)
--     where verify_state in ('waiting', 'capped') and status in ('unreviewed', 'accepted')
--       and valid_to is null;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

select onebrain_deploy.index($ddl$
create index if not exists memories_targeted_idx on memories (workspace_id, created_at desc, id desc)
  where targeted_at is not null and status in ('unreviewed', 'accepted')
$ddl$);

select onebrain_deploy.index($ddl$
create index if not exists memories_targeted_skills_idx
  on memories (workspace_id, created_at desc, id desc)
  where targeted_at is not null and status in ('unreviewed', 'accepted')
    and kind in ('procedure', 'correction')
$ddl$);

select onebrain_deploy.index($ddl$
create index if not exists memories_regroup_idx on memories (workspace_id, created_at desc, id desc)
  where regroup_at is not null
$ddl$);

select onebrain_deploy.index($ddl$
create index if not exists memories_verify_wait_idx on memories (workspace_id, created_at, id)
  where verify_state in ('waiting', 'capped') and status in ('unreviewed', 'accepted')
    and valid_to is null
$ddl$);
