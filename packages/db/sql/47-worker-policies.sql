-- The worker's role writes only what its jobs write. It also serves the worker's own /embed
-- port, so a bug there must not reach members, grants or keys. Its jobs write chunks and
-- chunk_embeddings (the chunk job, the rebuild's orphan delete, the re-embed, the key-revoke job's
-- delete), and clear embedding_settings.reindexing under 60-embedding-settings.sql's own policy;
-- they write nothing else and record no audit event. So every other table of 02's list keeps only
-- a select policy and loses the write privileges. A definer function the worker calls runs as the
-- owner, so it is not touched. Replaces the <table>_worker policies 02-workspace-policies.sql
-- creates; safe to run again.
do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  foreach t in array array[
    'workspace_members', 'groups', 'group_members', 'agent_keys', 'nodes', 'file_versions',
    'skill_versions', 'grants', 'source_items', 'memories', 'improvements', 'workspace_keys',
    'audit_events'
  ] loop
    perform onebrain_deploy.policy(t, t || '_worker', format('create policy %I on %I for select to onebrain_worker using (%s)', t || '_worker', t, wall));
    execute format('revoke insert, update, delete, truncate on %I from onebrain_worker', t);
  end loop;
end $$;
revoke truncate on chunks, chunk_embeddings from onebrain_worker;

-- A chunk or embedding write locks the workspace's key row for share first, and answers its state:
-- a revoke's update then waits for the write to commit, or the write sees the revoke, so the
-- key-revoke job's delete always runs after it. A definer function, because a row lock needs an
-- update right the worker does not have on workspace_keys. Only the current workspace's row.
create or replace function lock_workspace_key() returns text
language sql volatile security definer set search_path = public, pg_temp as $$
  select state from workspace_keys where workspace_id = app_workspace_id() for share
$$;
revoke execute on function lock_workspace_key() from public;
grant execute on function lock_workspace_key() to onebrain_worker;
