-- Whether the activity rollup (rollupActivity, packages/domain/src/analytics/rollup.ts) has counted
-- the current workspace's audit log to within one pass (5,000 events, ROLLUP_PASS_ROWS) of its
-- newest event: GET analytics/overview's `complete`. True for a workspace with no event; false
-- for one with events and no cursor yet. onebrain_app may read neither activity_cursor (worker
-- only) nor every audit row, so a definer answers this one boolean. It reads the newest seq by the
-- (workspace_id, seq) index, one step, and no audit row's content. Safe to run again.
create or replace function activity_rollup_complete() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with head as (
    select coalesce(max(e.seq), 0) as seq from audit_events e
     where e.workspace_id = app_workspace_id()
  ), cur as (
    select c.last_seq from activity_cursor c where c.workspace_id = app_workspace_id()
  )
  select case
    when (select seq from head) = 0 then true
    when not exists (select 1 from cur) then false
    else (select seq from head) - (select last_seq from cur) < 5000
  end
$$;

revoke execute on function activity_rollup_complete() from public;
grant execute on function activity_rollup_complete() to onebrain_app;
