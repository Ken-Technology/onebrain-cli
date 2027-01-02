-- GET loop/status (S-tier task 07): what the loop's gate holds and what it dropped. Safe to run
-- again.
--
-- loop_status_counts (84-loop-status.sql) keeps its four counts. Every file here runs again on
-- each deploy, 84 before this one, and create or replace cannot change a function's return type,
-- so the two new counts are this second definer function rather than a wider loop_status_counts.
-- Same rule as 84: the counts cover the whole workspace, other people's private proposals
-- included, and answer a workspace admin who is a person only; no row, no id, no text.
-- Only the gate writes the statuses deferred and dropped (loop/gate-write.ts, and
-- createLoopImprovement for a new deferred row), and putFile keeps an AI client's write to a
-- skill deferred for the gate (S-tier D2), so every row with one is the gate's, whoever proposed
-- it: an old pending row of a person that the gate settled counts too.
create or replace function loop_gate_counts(p_since timestamptz)
returns table (proposals_deferred integer, proposals_dropped integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws constant uuid := app_workspace_id();
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin reads the loop status' using errcode = 'OB403';
  end if;
  return query select
    -- Held now: not checked yet, no calibration yet, the spend cap, endpoint trouble, an answer it
    -- could not use, or a write to a skill waiting for the skill check.
    (select count(*) from improvements i
      where i.workspace_id = v_ws and i.status = 'deferred')::integer,
    -- Dropped since p_since. A drop sets decided_at (dropImprovement).
    (select count(*) from improvements i
      where i.workspace_id = v_ws and i.status = 'dropped'
        and coalesce(i.decided_at, i.created_at) >= p_since)::integer;
end $$;

revoke execute on function loop_gate_counts(timestamptz) from public;
grant execute on function loop_gate_counts(timestamptz) to onebrain_app;
