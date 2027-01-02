-- DEV-35560: a deleted file is nothing to look below. Safe to run again.
--
-- readable_node_ids_now() (102-readable-once.sql) gets one condition more, `and n.kind <> 'file'` where it
-- gathers v_deleted. The set is the same one, id for id.
--
-- It works out what lies below a deleted node by asking nodes_ancestors_idx with one key for each
-- deleted node, for every request that reads anything. Those were the deleted files too, and nothing
-- lies below a file: ensureFolder and the two moves (101-move.sql, 102-move-subtree.sql) refuse a
-- parent that is one, and a node's kind changes between folder and skill only. The database holds both,
-- for every role a request or a job runs as (442-nothing-below-a-file.sql, which says what is left to the
-- owner): without that guard a node below a file would stay in the set when the file is deleted.
-- Deleting a folder marks every file below it, and they stay for 30 days (100-purge-deleted.sql). So
-- after a folder of 5,000 files was deleted, every request of everybody in the workspace asked 5,000
-- keys more for a month.
--
-- Each key costs twice: once to find its place in the index, and once for each row on the index's
-- pending list (rows written since autovacuum last analyzed nodes), which a scan compares with every
-- key. Processor time of one set for an admin, among 22,000 nodes:
--
--   deleted files, rows waiting    before   after
--     198, 250                      25 ms   22 ms
--   1,198, 250                      38 ms   21 ms
--   5,198, 0                        69 ms   21 ms
--   5,198, 250                     122 ms   21 ms
--  15,198, 250                     575 ms   28 ms
--
-- A deleted folder or skill is a key as before. A deleted file itself stays out of the set by the
-- function's last query, `n.deleted_at is null`, as it did.
--
-- This changes the function 102 has just made, in the same transaction, and holds no copy of it: 102
-- stays the one place that says who may read what, and a change made there is live. Should 102 no longer
-- have the text below, this does nothing, the answers stay right, and deleted-keys.test.ts fails.
do $$
begin
  execute replace(pg_get_functiondef('readable_node_ids_now()'::regprocedure),
                  'filter (where n.deleted_at is not null)',
                  'filter (where n.deleted_at is not null and n.kind <> ''file'')');
end
$$;
