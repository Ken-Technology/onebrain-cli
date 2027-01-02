-- model_usage summed by workspace, UTC day and job kind (DEV-16060). The cap check before every
-- model call (models/cap.ts roomLeft), GET loop/status, GET loop/overview and GET loop/usage read
-- these sums. Each summed the month's model_usage rows before: 0.44 s at a million rows,
-- on every cap check, and the month grows until the 1st. Safe to run again.
--
-- Exact, never an estimate: the triggers below change the sums in the statement that changes
-- model_usage, so they commit or roll back with its rows. model_usage is append-only for every
-- role (70-loop-tables.sql, 71-loop-role.sql); the delete and update triggers keep the sums exact
-- also for what the owner does (a workspace's delete cascades to both tables; tests clear rows).
-- A call's insert locks its workspace's row of the day and kind until its transaction commits
-- (models/call.ts settleCall and loop/batches.ts close are short). Rows are summed in key order,
-- so two statements lock the same rows in the same order.
--
-- A table made here, not in schema.ts, like loop_locks (87-loop-lock.sql): the triggers are its
-- only writers and the file fills it, so the table, its triggers and its backfill ship together.
-- No CHECK on job_kind: every value comes from model_usage, which checks it. No id: a day and kind
-- of a workspace has one row (the primary key). Deleting the workspace takes its rows with it.
create table if not exists model_usage_days (
  workspace_id uuid not null references workspaces (id) on delete cascade,
  day date not null, -- the UTC day of model_usage.at
  job_kind text not null,
  calls bigint not null,
  chars_read bigint not null,
  input_tokens bigint not null,
  cached_tokens bigint not null,
  output_tokens bigint not null,
  cost_microusd bigint not null,
  constraint model_usage_days_pk primary key (workspace_id, day, job_kind)
);

-- One function for the three triggers: subtract the rows a delete or an update took away, add the
-- rows an insert or an update wrote. A definer, as no role but the owner writes the sums.
create or replace function model_usage_days_apply() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op in ('DELETE', 'UPDATE') then
    update model_usage_days d
       set calls = d.calls - o.calls, chars_read = d.chars_read - o.chars_read,
           input_tokens = d.input_tokens - o.input_tokens,
           cached_tokens = d.cached_tokens - o.cached_tokens,
           output_tokens = d.output_tokens - o.output_tokens,
           cost_microusd = d.cost_microusd - o.cost_microusd
      from (select workspace_id, (at at time zone 'UTC')::date as day, job_kind, count(*) as calls,
                   sum(chars_read) as chars_read, sum(input_tokens) as input_tokens,
                   sum(cached_tokens) as cached_tokens, sum(output_tokens) as output_tokens,
                   sum(cost_microusd) as cost_microusd
              from old_rows group by 1, 2, 3) o
     where d.workspace_id = o.workspace_id and d.day = o.day and d.job_kind = o.job_kind;
    -- A day and kind with no row left has no entry, as GET loop/usage lists only days with a call.
    delete from model_usage_days d
     using (select distinct workspace_id, (at at time zone 'UTC')::date as day, job_kind
              from old_rows) o
     where d.workspace_id = o.workspace_id and d.day = o.day and d.job_kind = o.job_kind
       and d.calls = 0;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    insert into model_usage_days as d (workspace_id, day, job_kind, calls, chars_read,
                                       input_tokens, cached_tokens, output_tokens, cost_microusd)
    select workspace_id, (at at time zone 'UTC')::date, job_kind, count(*), sum(chars_read),
           sum(input_tokens), sum(cached_tokens), sum(output_tokens), sum(cost_microusd)
      from new_rows group by 1, 2, 3
     order by 1, 2, 3
    on conflict (workspace_id, day, job_kind) do update
      set calls = d.calls + excluded.calls, chars_read = d.chars_read + excluded.chars_read,
          input_tokens = d.input_tokens + excluded.input_tokens,
          cached_tokens = d.cached_tokens + excluded.cached_tokens,
          output_tokens = d.output_tokens + excluded.output_tokens,
          cost_microusd = d.cost_microusd + excluded.cost_microusd;
  end if;
  return null;
end $$;

revoke execute on function model_usage_days_apply() from public;

-- Per statement, with the statement's rows: a statement of many rows (a test's bulk insert, a
-- workspace's delete) changes each sum once. A trigger with transition tables has one event.
select onebrain_deploy.trigger('model_usage', 'model_usage_days_insert', $ddl$
create trigger model_usage_days_insert after insert on model_usage
  referencing new table as new_rows
  for each statement execute function model_usage_days_apply()
$ddl$);
select onebrain_deploy.trigger('model_usage', 'model_usage_days_delete', $ddl$
create trigger model_usage_days_delete after delete on model_usage
  referencing old table as old_rows
  for each statement execute function model_usage_days_apply()
$ddl$);
select onebrain_deploy.trigger('model_usage', 'model_usage_days_update', $ddl$
create trigger model_usage_days_update after update on model_usage
  referencing old table as old_rows new table as new_rows
  for each statement execute function model_usage_days_apply()
$ddl$);

-- Read as model_usage is read (70-loop-tables.sql): the worker and the loop in their workspace,
-- the API by workspace admins only. Nobody but the triggers writes, so each policy is for select.
select onebrain_deploy.row_security('model_usage_days');
select onebrain_deploy.policy('model_usage_days', 'model_usage_days_worker', $ddl$
create policy model_usage_days_worker on model_usage_days for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('model_usage_days', 'model_usage_days_loop', $ddl$
create policy model_usage_days_loop on model_usage_days for select to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('model_usage_days', 'model_usage_days_app', $ddl$
create policy model_usage_days_app on model_usage_days for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select is_workspace_admin()))
$ddl$);

-- 0000's default privileges gave onebrain_app and onebrain_worker all four on the new table.
revoke all on model_usage_days from onebrain_app, onebrain_worker, onebrain_loop;
grant select on model_usage_days to onebrain_app, onebrain_worker, onebrain_loop;

-- The sums of the rows model_usage already has, once: on the run that first states the triggers
-- above (migrate.ts makes them at the end of this transaction), or after the sums were emptied by
-- hand. The lock keeps every insert out until the transaction commits, so a row committed before
-- it is summed here and a row committed after it by its trigger: nothing in between. A run that
-- finds the triggers there and the sums too, or model_usage with no row, takes no lock.
do $$
begin
  if exists (select 1 from pg_trigger
              where tgrelid = 'model_usage'::regclass and tgname = 'model_usage_days_insert')
     and (exists (select 1 from model_usage_days) or not exists (select 1 from model_usage)) then
    return;
  end if;
  lock table model_usage in share row exclusive mode;
  -- What model_usage holds now, in place of any sum there: exact for every day and kind it has.
  insert into model_usage_days as d (workspace_id, day, job_kind, calls, chars_read, input_tokens,
                                     cached_tokens, output_tokens, cost_microusd)
  select workspace_id, (at at time zone 'UTC')::date, job_kind, count(*), sum(chars_read),
         sum(input_tokens), sum(cached_tokens), sum(output_tokens), sum(cost_microusd)
    from model_usage group by 1, 2, 3
  on conflict (workspace_id, day, job_kind) do update
    set calls = excluded.calls, chars_read = excluded.chars_read,
        input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
        output_tokens = excluded.output_tokens, cost_microusd = excluded.cost_microusd;
end $$;

-- 101-loop-overview.sql's function, with the month's spend read from the sums: at most 31 days of
-- each job kind instead of every row of the month. p_month_start is the first instant of a UTC
-- month (loop/overview.ts passes monthStart), so its days are exactly the month's rows. The newest
-- call's time stays a read of model_usage_at_idx: one row.
create or replace function loop_overview_state(p_month_start timestamptz)
returns table (enabled boolean, paused_reason text, monthly_cap_cents integer,
               month_cost_microusd bigint, in_flight_microusd bigint, last_call_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(s.enabled, false), s.paused_reason, s.monthly_cap_cents,
         (select coalesce(sum(u.cost_microusd), 0)::bigint from model_usage_days u
           where u.workspace_id = w.id and u.day >= (p_month_start at time zone 'UTC')::date
             -- A month later in UTC, whatever the session's time zone.
             and u.day < ((p_month_start at time zone 'UTC') + interval '1 month')::date),
         (select coalesce(sum(b.estimate_microusd), 0)::bigint from loop_batches b
           where b.workspace_id = w.id and b.state = 'submitted'),
         (select max(u.at) from model_usage u where u.workspace_id = w.id)
    from (select app_workspace_id() as id) w
    left join loop_settings s on s.workspace_id = w.id
$$;

revoke execute on function loop_overview_state(timestamptz) from public;
grant execute on function loop_overview_state(timestamptz) to onebrain_app;
