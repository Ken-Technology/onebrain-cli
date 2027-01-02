-- DEV-19110: a vector search narrowed by a time range counts the memories in it through an index.
--
-- A search whose query names a time (today, last week, since a date: parseQuery,
-- packages/domain/src/query/parse.ts) keeps only the memories whose valid_from falls in that range.
-- The HNSW walk (46-vector-index.sql) drops the others after it reads them, and it stops after
-- hnsw.max_scan_tuples rows, so a short range came back with fewer results than asked. nearest
-- (packages/domain/src/search/query.ts) now first counts the vectors the search can keep, and ranks
-- them all exactly when they are few. It reads the range's memories through this index, then each
-- one's chunks and vectors by id: the cost follows the range, not the workspace's memories. Without
-- it the count read every memory of the workspace (over a million rows in a large one).
-- packages/domain/test/search/vector-filtered.test.ts checks that the count uses it.
--
-- This folder runs inside one transaction on every migrate, so the first build holds a SHARE lock
-- on memories: reads go on, every memory write waits. Where memories has over 100,000 rows,
-- onebrain_deploy.index refuses the build and fails the deploy. So before the deploy that
-- carries this file, run this there with the admin connection:
--   create index concurrently if not exists memories_valid_from_idx on memories (workspace_id, valid_from);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists memories_valid_from_idx on memories (workspace_id, valid_from)
$ddl$);
