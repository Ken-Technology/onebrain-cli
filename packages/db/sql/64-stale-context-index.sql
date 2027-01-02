-- Task 78: the chunks backfillContext still rebuilds (staleChunks in
-- packages/domain/src/chunks/context.ts), so each batch of 500 and each hourly run reads those, not
-- every chunk of the workspace. The 1 is CONTEXT_VERSION, which staleChunks writes into its
-- statement so every plan, a generic one too, matches this condition. onebrain_deploy.index makes
-- only an index whose name is not there yet, so a new CONTEXT_VERSION makes a new index under a
-- new name with the new number, and drops this one. The first build holds a SHARE lock on chunks
-- (chunk jobs, the backfill and deletes wait, search reads on); on a large table, build it first
-- with the admin connection:
--   create index concurrently if not exists chunks_stale_context_idx on chunks (workspace_id) where context_version is distinct from 1;
select onebrain_deploy.index($ddl$
create index if not exists chunks_stale_context_idx on chunks (workspace_id) where context_version is distinct from 1
$ddl$);
