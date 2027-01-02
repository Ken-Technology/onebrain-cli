-- GET loop/overview and GET loop/activity (web task 21). Safe to run again.
--
-- Any member reads them, but loop_settings, model_usage, loop_batches and extractions are readable
-- to workspace admins only (70-loop-tables.sql). These two definer functions answer numbers, a
-- reason word and times for the caller's workspace, and nothing else: no row, no id, no text.

-- The loop's switch, its stored pause, its cap, the spend of the UTC month that starts at
-- p_month_start, the estimate of the batches in flight, and the time of its newest model call.
-- getLoopOverview turns them into enabled, paused and lastRunAt by getLoopStatus's rule
-- (loop/status.ts), on the sums monthUsage and inFlightMicroUsd take (models/).
-- 301-model-usage-days.sql replaces it, with the month's spend read from model_usage_days.
create or replace function loop_overview_state(p_month_start timestamptz)
returns table (enabled boolean, paused_reason text, monthly_cap_cents integer,
               month_cost_microusd bigint, in_flight_microusd bigint, last_call_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(s.enabled, false), s.paused_reason, s.monthly_cap_cents,
         (select coalesce(sum(u.cost_microusd), 0)::bigint from model_usage u
           where u.workspace_id = w.id and u.at >= p_month_start
             -- A month later in UTC, whatever the session's time zone.
             and u.at < ((p_month_start at time zone 'UTC') + interval '1 month') at time zone 'UTC'),
         (select coalesce(sum(b.estimate_microusd), 0)::bigint from loop_batches b
           where b.workspace_id = w.id and b.state = 'submitted'),
         (select max(u.at) from model_usage u where u.workspace_id = w.id)
    from (select app_workspace_id() as id) w
    left join loop_settings s on s.workspace_id = w.id
$$;

-- Sources the loop finished reading (an extraction row reached done), per calendar day in p_tz,
-- from p_from on, each source once a day. Only sources the caller may read, by the rule of the
-- source_items_app policy (32-access-fast.sql): a definer bypasses row-level security, so it is
-- written here. A change to that policy changes this function in the same pull request.
-- 374-access-sources.sql replaces both, with the access rules in them.
create or replace function loop_sources_read(p_from timestamptz, p_tz text)
returns table (day date, sources integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select (e.updated_at at time zone p_tz)::date, count(distinct e.source_item_id)::integer
    from extractions e
    join source_items si on si.workspace_id = e.workspace_id and si.id = e.source_item_id
   where e.workspace_id = app_workspace_id() and e.state = 'done' and e.updated_at >= p_from
     and (si.folder_node_id in (select unnest((select readable_node_ids())))
          or (si.folder_node_id is null and si.owner_principal_id = app_acts_as()))
   group by 1
$$;

revoke execute on function loop_overview_state(timestamptz) from public;
revoke execute on function loop_sources_read(timestamptz, text) from public;
grant execute on function loop_overview_state(timestamptz) to onebrain_app;
grant execute on function loop_sources_read(timestamptz, text) to onebrain_app;
