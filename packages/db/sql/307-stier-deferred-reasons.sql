-- GET loop/status (task 132): the changes the gate holds now, by why they wait. Safe to run again.
--
-- loop_gate_counts (207-stier-loop-status.sql) keeps its two counts: create or replace cannot
-- change a function's return type, so the counts by reason are this third definer function. Same
-- rule as 84 and 207: the whole workspace, other people's private proposals included, for a
-- workspace admin who is a person only; reasons and counts, no row, no id, no text. A deferred row
-- with no reason has not been checked yet: it counts as `gate`, the reason a check that could not
-- be used leaves.
create or replace function loop_deferred_counts()
returns table (reason text, n integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws constant uuid := app_workspace_id();
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin reads the loop status' using errcode = 'OB403';
  end if;
  return query
    select coalesce(i.deferred_reason, 'gate'), count(*)::integer
      from improvements i
     where i.workspace_id = v_ws and i.status = 'deferred'
     group by 1
     order by 1;
end $$;

revoke execute on function loop_deferred_counts() from public;
grant execute on function loop_deferred_counts() to onebrain_app;
