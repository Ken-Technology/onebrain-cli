-- A folder's memories by time, newest first (DEV-20545). The folder-profiles job takes each map
-- folder's centroid from its newest filed memories (packages/domain/src/folder-map/profiles.ts,
-- writeProfiles: one probe per map folder, `order by created_at desc, id desc limit 200`). Without
-- it each probe walked memories_created_idx through every memory of the workspace looking for the
-- folder's: on a test workspace of 150,000 memories, all of them in the landing folder and the
-- capture folder, with 15 map folders, the centroid statement took 2.2 s
-- every 6 hours and after every save of the map, the longer the more memories. With it each probe
-- reads the folder's own newest entries and stops. A memory insert adds one entry.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. The first build holds a
-- SHARE lock on memories: reads go on, every memory write waits. On a large table, run this first
-- with the admin connection, then migrate:
--   create index concurrently if not exists memories_folder_created_idx on memories
--     (workspace_id, folder_node_id, created_at desc, id desc);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.
select onebrain_deploy.index($ddl$
create index if not exists memories_folder_created_idx on memories
  (workspace_id, folder_node_id, created_at desc, id desc)
$ddl$);
