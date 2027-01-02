-- DEV-22156: a workspace's memories of a kind, newest first.
--
-- A search whose query names a memory kind (decided, prefer, how to: parseQuery,
-- packages/domain/src/query/parse.ts) keeps only the memories of that kind. The HNSW walk
-- (46-vector-index.sql) drops the others after it reads them, and it stops after
-- hnsw.max_scan_tuples (20,000) rows, so a kind that is under about 0.26% of the vectors the walk
-- passes came back with fewer than 50 results. When a memories-only walk comes back short, nearest
-- (packages/domain/src/search/query.ts) now counts the workspace's memories of the kinds asked for
-- through this index's (workspace_id, kind), then each one's chunks and vectors by id, and ranks
-- them all exactly when there are no more than the walk visits: the cost follows the kind, not the
-- workspace's memories. Without it the count read every memory of the workspace (over a million
-- rows in a large one).
--
-- created_at desc, id desc after the kind: the brief's recent decisions
-- (packages/domain/src/brief/brief.ts) and GET memories with a kind (memories/list.ts) read a kind
-- newest first under a limit, and walk this index in that order, a kind's newest only. On
-- (workspace_id, kind) alone the planner read every decision of the workspace and sorted them,
-- where it had walked memories_created_idx (packages/domain/test/memories/created-index.test.ts).
--
-- On the column, not on coalesce(kind, 'fact'): the search reads memories as onebrain_app, under
-- row-level security, where Postgres lets only leakproof terms into an index condition, and it
-- counts coalesce as leaky. An index on the expression served only its workspace_id there. The
-- search asks for `kind = any(...)`, and `or kind is null` for facts, which this index serves.
-- packages/domain/test/search/vector-filtered.test.ts checks the count's plan.
--
-- This folder runs inside one transaction on every migrate, so the first build holds a SHARE lock
-- on memories: reads go on, every memory write waits. Where memories has over 100,000 rows,
-- onebrain_deploy.index refuses the build and fails the deploy. So before the deploy that
-- carries this file, run this there with the admin connection:
--   create index concurrently if not exists memories_kind_created_idx on memories
--     (workspace_id, kind, created_at desc, id desc);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists memories_kind_created_idx on memories
  (workspace_id, kind, created_at desc, id desc)
$ddl$);
