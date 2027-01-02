-- Cloud task 26 (DEV-20381): PATCH /v1/workspaces/{workspace} with transcriptRetentionDays, how
-- many days a captured session's transcript is kept: 30 to 3,650, or null to keep it until
-- someone deletes it (the column's check holds the range; the domain checks it first). The app
-- roles may only read workspaces, so this definer function sets it, behind the wall
-- set_capture_folder uses (44-capture-folder.sql): lifecycle_check_admin refuses anyone but a
-- person who is an admin of the transaction's workspace. A change stamps
-- transcript_retention_changed_at, from which the transcript-expire job holds every transcript of
-- the workspace 30 more days (spec 7.3). Saving the value it already has stamps nothing. Safe to
-- run again.
create or replace function set_transcript_retention(p_workspace uuid, p_days integer) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces
     set transcript_retention_days = p_days, transcript_retention_changed_at = now()
   where id = p_workspace and transcript_retention_days is distinct from p_days;
end $$;

revoke execute on function set_transcript_retention(uuid, integer) from public;
grant execute on function set_transcript_retention(uuid, integer) to onebrain_app;
