-- The workspaces the activity-rollup job walks (rollupActivity,
-- packages/domain/src/analytics/rollup.ts). onebrain_worker sees a workspace row only inside that
-- workspace's own transaction (workspaces_worker, 02-workspace-policies.sql), so a definer
-- function that does this one thing lists them, like purge_deleted_workspaces
-- (100-purge-deleted.sql). Ids only. Safe to run again.
--
-- Oldest cursor first: a workspace with no cursor yet, then the one whose cursor moved longest
-- ago. A run stops when its event budget is spent, so the workspaces it did not reach go first in
-- the next run instead of waiting behind the same lowest ids every time.
create or replace function activity_rollup_workspaces() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id
    from workspaces w
    left join activity_cursor c on c.workspace_id = w.id
   order by c.updated_at nulls first, w.id
$$;

revoke execute on function activity_rollup_workspaces() from public;
grant execute on function activity_rollup_workspaces() to onebrain_worker;
