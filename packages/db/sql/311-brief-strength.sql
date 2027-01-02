-- A workspace's live memories by the confidence their own row gives them, strongest first, then
-- newest (task 155). The brief reads its strongest candidates from it (brief/brief.ts, STRENGTH),
-- so an old memory nobody has read yet still reaches "What you should know" when thousands of
-- newer, weaker ones exist. Without it the brief sorted every live memory of the workspace.
--
-- The expression is STRENGTH as brief.ts builds it from salience/weights.ts, without the table
-- alias: tier base plus the verifier's part, under the caps of tier 6, a failed check and the
-- spend cap. Change a weight and this index no longer serves the brief
-- (packages/domain/test/memories/created-index.test.ts fails): state it again under a new name,
-- and drop this one.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. The first build holds a
-- SHARE lock on memories: reads go on, every memory write waits. On a large table, run this first
-- with the admin connection, then migrate (the same statement with "concurrently" after "index").
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.
select onebrain_deploy.index($ddl$
create index if not exists memories_strength_idx on memories (
  workspace_id,
  (least(case coalesce(source_tier, 4) when 1 then 0.75 when 2 then 0.65 when 3 then 0.55
           when 4 then 0.5 when 5 then 0.45 when 6 then 0.2 end
         + case when verify_state = 'supported'
             then 0.15 * least(greatest(coalesce(verifier_confidence, 0), 0), 1) else 0 end,
         case when source_tier = 6 then 0.3 else 1 end,
         case verify_state when 'unsupported' then 0.3 when 'capped' then 0.4 else 1 end)) desc,
  created_at desc,
  id desc
) where status in ('unreviewed', 'accepted')
$ddl$);
