-- The target search's queue (packages/domain/src/loop/tick/find-targets.ts): per workspace, the
-- memories the loop has not looked at yet, oldest first. Partial, so a memory leaves the index when
-- targeted_at is set. Memories from before the loop was switched on stay in it until the first
-- pass looks at them; the range on created_at skips them.
--
-- The search itself is plain SQL in packages/domain/src/loop/targets.ts: the loop role reads
-- memories, chunks, chunk_embeddings, nodes and file_versions through its own policies
-- (71-loop-role.sql), and may_feed and owner_can_read (73-readers-of.sql) are granted to it, so no
-- function is needed here. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists memories_untargeted_idx on memories (workspace_id, created_at)
  where targeted_at is null
$ddl$);
