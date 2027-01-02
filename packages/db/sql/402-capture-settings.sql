-- What the machines of a team send of their agent sessions (DEV-34294): which sessions, and how long
-- one rests before a part of it goes up. Both are read by GET capture/config. The app roles may only
-- read workspaces, so an admin who is a person sets them here (lifecycle_check_admin, sql/41).
-- Neither writes an audit row, as set_agents_may_widen, set_transcript_retention and set_agent_messages
-- write none: updateWorkspace (packages/domain/src/lifecycle/update.ts) records the change in the same
-- transaction, and no other code may call them.

-- 'person', 'all', or null for the default, which is 'person'.
create or replace function set_capture_sessions(p_workspace uuid, p_sessions text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set capture_sessions = p_sessions where id = p_workspace;
end $$;
revoke execute on function set_capture_sessions(uuid, text) from public;
grant execute on function set_capture_sessions(uuid, text) to onebrain_app;

-- 1 to 43,200 minutes, or null for the default of 30 seconds.
create or replace function set_capture_quiet_minutes(p_workspace uuid, p_minutes integer) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set capture_quiet_minutes = p_minutes where id = p_workspace;
end $$;
revoke execute on function set_capture_quiet_minutes(uuid, integer) from public;
grant execute on function set_capture_quiet_minutes(uuid, integer) to onebrain_app;
