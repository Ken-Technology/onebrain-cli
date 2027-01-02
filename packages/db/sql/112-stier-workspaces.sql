-- S-tier memory (DEV-14555): which workspaces the new scheduled jobs visit, and the one way to
-- set a workspace's global paths. Safe to run again.

-- The worker's connection has no workspace until a job sets one, and its policies show it nothing
-- without one. A job that walks workspaces asks a definer function for the ids, as the activity
-- rollup does (activity_rollup_workspaces, 104-activity-rollup.sql). Ids only.
-- usage_pending_workspaces: the workspaces with a use event nobody rolled up yet (the partial
-- index usage_events_unrolled_idx holds exactly those rows).
create or replace function usage_pending_workspaces() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct e.workspace_id from usage_events e where e.rolled_at is null order by 1
$$;

-- stier_workspaces: every workspace, for the worker jobs that visit each one (the quality rollup,
-- the digest email, the chunk-context backfill). The dream check and the accuracy judge run on
-- the loop connection and list with loop_workspaces() (72-loop-agent.sql): the loop is on there.
create or replace function stier_workspaces() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id from workspaces w order by w.id
$$;

revoke execute on function usage_pending_workspaces(), stier_workspaces() from public;
grant execute on function usage_pending_workspaces(), stier_workspaces() to onebrain_worker;

-- The workspace's global paths: the paths every scoped search also covers. The app roles may only
-- read workspaces, so this definer function is the one way to set them, like set_capture_folder
-- (44-capture-folder.sql), and like it they follow a folder that moves. lifecycle_check_admin
-- (41-lifecycle.sql) refuses anyone but a person who is an admin of the transaction's workspace.
-- The domain validates and normalizes the paths; an empty list is stored as null, which reads as
-- empty.
create or replace function set_global_paths(p_workspace uuid, p_paths text[]) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set global_paths = nullif(p_paths, '{}'::text[]) where id = p_workspace;
end $$;

revoke execute on function set_global_paths(uuid, text[]) from public;
grant execute on function set_global_paths(uuid, text[]) to onebrain_app;
