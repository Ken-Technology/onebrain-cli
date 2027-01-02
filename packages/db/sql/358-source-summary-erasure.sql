-- Task 24 (cloud, DEV-20381): a source's summary with the erasure's term masked, sealed by the job
-- (the summary's JSON under source_items.summary_enc). Only a row that has a summary is written,
-- and summary_at is left as it is, so the summary job does not write it again. The summary job's
-- own writer (source_set_summary) refuses while an erasure is queued or running, so no summary
-- lands between this job's read and this write. Safe to run again.
create or replace function erase_set_source_summary(p_erasure uuid, p_id uuid, p_summary bytea)
returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s set summary_enc = p_summary
   where s.workspace_id = app_workspace_id() and s.id = p_id and s.summary_enc is not null;
end $$;
revoke execute on function erase_set_source_summary(uuid, uuid, bytea) from public;
grant execute on function erase_set_source_summary(uuid, uuid, bytea) to onebrain_worker;
