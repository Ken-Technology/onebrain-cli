-- Task 17 (loop), changed by hardening 27: what a key revoke and a workspace delete need for the
-- learning loop's tables. Safe to run again. Like 43-key-refs.sql beside 41-lifecycle.sql, this
-- file only adds: it never gives a second definition of another file's function.

-- What the key-revoke job (deleteSearchData, packages/domain/src/lifecycle/revoke.ts) removes from
-- the loop's tables, in the same transaction as the search data. The worker role only reads these
-- tables (70-loop-tables.sql), so this runs as the owner. Only for the transaction's workspace, and
-- only once its key is revoked: a stray or forged job cannot wipe a live workspace.
-- Deleted: the rows holding text drawn from content (memory_evidence.quote_enc, every extraction
-- with its candidates_enc), the vectors kept of forgotten memories (forgotten_memories,
-- 88-loop-forgotten.sql: drawn from a memory's text like a chunk's vector, which the job deletes
-- beside this) and the workspace's own model key (loop_settings.key_enc). The loop is
-- switched off, and every batch the provider still holds is marked failed, so nothing polls or
-- applies it. memory_targets and model_usage hold ids and numbers only and stay; so do the memories
-- and improvements the loop wrote, unreadable without the key like every other one.
-- Also deleted (hardening 27): the workspace's ids in loop_orphans (83-loop-orphans.sql). They wait
-- for the tick to erase the proposals that cited them, but the tick never serves a revoked key
-- (loop_orphan_workspaces), and those proposals can no longer be read or overwritten: the ids would
-- only stay forever. Neither writer lists one once the revoke has committed (delete_source and
-- purge_deleted read the key's state), and delete_source locks the key row, so a revoke in flight
-- waits for it. The count is not returned: a function's return type cannot be replaced, and no
-- event counts it.
-- Defined again, with one more statement, by 111-stier-lifecycle.sql, which runs later: change it there.
create or replace function delete_loop_data(p_workspace uuid)
returns table (deleted_evidence integer, deleted_extractions integer, failed_batches integer)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  if not exists (
    select 1 from workspace_keys k where k.workspace_id = p_workspace and k.state = 'revoked'
  ) then
    raise exception 'the workspace key is not revoked' using errcode = 'OB403';
  end if;
  delete from memory_evidence e where e.workspace_id = p_workspace;
  get diagnostics deleted_evidence = row_count;
  delete from extractions x where x.workspace_id = p_workspace;
  get diagnostics deleted_extractions = row_count;
  delete from forgotten_memories f where f.workspace_id = p_workspace;
  delete from loop_orphans o where o.workspace_id = p_workspace;
  update loop_batches b
     set state = 'failed', finished_at = coalesce(b.finished_at, now())
   where b.workspace_id = p_workspace and b.state = 'submitted';
  get diagnostics failed_batches = row_count;
  update loop_settings s
     set enabled = false, key_enc = null, updated_at = now()
   where s.workspace_id = p_workspace;
  return next;
end $$;

revoke execute on function delete_loop_data(uuid) from public;
grant execute on function delete_loop_data(uuid) to onebrain_worker;
