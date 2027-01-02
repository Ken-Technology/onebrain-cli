-- PATCH /v1/workspaces/{workspace}: the folder a captured session lands in when its request names
-- none. The app roles may only read workspaces, so this definer function is the one way to set
-- it. It follows a folder that moves (move_settings, 102-move-subtree.sql). lifecycle_check_admin
-- (41-lifecycle.sql) refuses anyone but a person who is an admin of the transaction's workspace.
-- The domain normalizes the path; null clears it. Safe to run again.
create or replace function set_capture_folder(p_workspace uuid, p_folder text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set capture_folder = p_folder where id = p_workspace;
end $$;

revoke execute on function set_capture_folder(uuid, text) from public;
grant execute on function set_capture_folder(uuid, text) to onebrain_app;
