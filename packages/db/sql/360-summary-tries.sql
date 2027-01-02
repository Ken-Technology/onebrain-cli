-- Cloud task 30 (DEV-20381): the summary job records a try that made no summary. Safe to run again.
--
-- Sets summary_tried_at and adds 1 to summary_tries when p_counted: the try may have been paid
-- for (a call that ran out of time, or an error after the call went out). The tick sends the row
-- again 2^least(summary_tries, 6) days later at the earliest (queueSummaries): 1 day after a try
-- that is not counted (the body is not in the store, the endpoint refused the request or turned
-- the call away), doubled for each counted one. No try marks the row done, so a worker with the wrong store or model
-- setting, or an endpoint that keeps running out of time, never leaves sessions without a summary
-- for good. Only a session of the loop's workspace with no summary_at yet is written. Answers the
-- new summary_tries, or null when no row was written.
create or replace function source_summary_tried(p_source uuid, p_counted boolean)
returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_tries integer;
begin
  update source_items s
     set summary_tried_at = now(),
         summary_tries = s.summary_tries + case when p_counted then 1 else 0 end
   where s.workspace_id = app_workspace_id() and s.id = p_source and s.kind = 'session'
     and s.summary_at is null
  returning s.summary_tries into v_tries;
  return v_tries;
end $$;
revoke execute on function source_summary_tried(uuid, boolean) from public;
grant execute on function source_summary_tried(uuid, boolean) to onebrain_loop;
