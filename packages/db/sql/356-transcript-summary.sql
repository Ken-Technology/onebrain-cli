-- Cloud task 22 (DEV-20381): the loop stores a session's summary. Safe to run again.
--
-- p_summary is encryptField's bytes for source_items.summary_enc, or null for a row whose answer
-- could not be used: summary_at says the job is done with the row either way, so it never runs
-- again. Only a session with no summary_at yet is written.
-- An erasure wins. While one of the workspace is queued or running, or when one finished at or
-- after p_read_at (when the job read the body), the summary may hold the erased term: nothing is
-- written and the answer is false, so the tick sends the job again and it reads the masked body.
create or replace function source_set_summary(p_source uuid, p_summary bytea, p_read_at timestamptz)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws constant uuid := app_workspace_id();
  v_rows integer;
begin
  if p_summary is not null and exists (
    select 1 from erasures e
     where e.workspace_id = v_ws
       and (e.state in ('queued', 'running') or e.finished_at >= p_read_at)) then
    return false;
  end if;
  update source_items s set summary_enc = p_summary, summary_at = now()
   where s.workspace_id = v_ws and s.id = p_source and s.kind = 'session' and s.summary_at is null;
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end $$;
revoke execute on function source_set_summary(uuid, bytea, timestamptz) from public;
grant execute on function source_set_summary(uuid, bytea, timestamptz) to onebrain_loop;

-- Whether an erasure of the loop's workspace is queued or running: the job reads it before the
-- model call, so it pays for no summary source_set_summary would refuse. It locks nothing (unlike
-- loop_erasure_terms), so a read-only transaction may call it. The check above still holds the race.
create or replace function loop_erasure_open()
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from erasures e
     where e.workspace_id = (select app_workspace_id()) and e.state in ('queued', 'running'))
$$;
revoke execute on function loop_erasure_open() from public;
grant execute on function loop_erasure_open() to onebrain_loop;
