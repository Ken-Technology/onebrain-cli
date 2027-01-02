-- A workspace's used memories, the most used first (DEV-34011). The brief of the whole workspace
-- reads its 200 most used from here (briefMemoryReads, packages/domain/src/brief/brief.ts): it walks
-- down from the top, checks each memory, and stops at place 200 with everything that ties there.
-- Before, it looked up and checked every used memory of the workspace, then sorted them.
--
-- The four counters are what the brief calls a use, added up as it adds them, and the predicate is
-- its filter word for word: change either there and the planner no longer takes this index
-- (packages/domain/test/brief/brief-most-used.test.ts fails). A row that was only shown is not in it.
--
-- What it costs: the usage rollup writes each row whose uses changed into this index and, since an
-- indexed value changed, into item_usage_pk again: such an update can no longer be heap-only. One
-- that only counts a memory as shown changes nothing here and stays heap-only where its page has
-- room.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. onebrain_deploy.index refuses
-- to build it on a table of over 100,000 rows, and the deploy stops. On a table near that size,
-- run this first with the admin connection, then migrate:
--   create index concurrently if not exists item_usage_most_used_idx on item_usage
--     (workspace_id, (reads + cited + acted_ok + useful) desc)
--     where item_kind = 'memory' and (reads > 0 or cited > 0 or acted_ok > 0 or useful > 0);
-- Then check that this answers true:
--   select indisvalid from pg_index where indexrelid = 'item_usage_most_used_idx'::regclass;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses, and running the statement again only skips it with a notice: drop it
-- and build again.
select onebrain_deploy.index($ddl$
create index if not exists item_usage_most_used_idx on item_usage
  (workspace_id, (reads + cited + acted_ok + useful) desc)
  where item_kind = 'memory' and (reads > 0 or cited > 0 or acted_ok > 0 or useful > 0)
$ddl$);
