-- A workspace's sources by their reference (DEV-34304). GET memories?source=claude-code:<session>
-- finds the session's sources from it, its parts, versions and subagents included, and then their
-- memories through memories_source_item_idx (packages/domain/src/memories/list.ts, sourcesNamed).
-- No other index holds external_ref: without it each such page reads every source of the workspace.
--
-- text_pattern_ops orders the references by their bytes, whatever the database's collation, so
-- "this reference and a # after it" is one range. Its operators are leakproof as LIKE is not, so the
-- planner may read the index before source_items_app has looked at a row. A source with a reference
-- adds one entry; one without is not in it.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. onebrain_deploy.index refuses
-- to build it on a table of over 100,000 rows, and the deploy stops. On such a table, run this first
-- with the admin connection, in a call of its own (it cannot run inside a transaction block), then
-- migrate:
--   create index concurrently if not exists source_items_ref_idx on source_items
--     (workspace_id, external_ref text_pattern_ops) where external_ref is not null;
-- Then check that this answers true:
--   select indisvalid from pg_index where indexrelid = 'source_items_ref_idx'::regclass;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses, and running the statement again only skips it with a notice: drop it
-- and build again.
select onebrain_deploy.index($ddl$
create index if not exists source_items_ref_idx on source_items
  (workspace_id, external_ref text_pattern_ops) where external_ref is not null
$ddl$);
