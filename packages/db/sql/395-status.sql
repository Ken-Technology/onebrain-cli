-- GET status (task 35): what tells whether learning needs a person, for anyone with a sign-in.
-- Safe to run again.
--
-- The loop's tables are an admin's alone (70-loop-tables.sql), and a member's problems come from
-- them too. This definer function answers the caller's workspace and nothing else: counts and times,
-- no row, no id, no text.
--   model_down_since  since when learning waits for its model: loop_settings.updated_at, which only
--                     a change of the pause moves while the pause is the endpoint's (loop/batches.ts,
--                     loop/settings.ts). Null when learning is off or not paused for it.
--   model_failed_at   when a call last met trouble at the model and set that pause. On the batch path
--                     the tick lifts the pause once it is 30 minutes old and the next submit sets it
--                     again, so between two tries this alone tells the model from the worker. Null
--                     when learning is off or no call did.
--   sessions_waiting  sessions not sent to a model yet, exact below exact_below() and an estimate from
--                     there on (369-counts.sql): a queued extraction row (a row at a batch
--   waiting_since     provider is being read), or none at all, for one that came since the switch-on
--                     (the worker down, say). That last part goes down source_items_outcomes_due_idx
--                     (322-stier-session-outcomes-index.sql) over 7 days at most, as the tick's own
--                     look does: never the whole table. waiting_since is when the oldest
--                     wait began: at the arrival, or when an old session was queued later (an admin
--                     asked to read old sources, loop/old-sources.ts).
--   server_since      when the server got its first team: a young one owes no backup yet.
create or replace function status_facts()
returns table (model_down_since timestamptz, model_failed_at timestamptz, sessions_waiting integer,
               waiting_since timestamptz, server_since timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  with settings as (
    select s.enabled, s.paused_reason, s.endpoint_failed_at, s.updated_at
      from loop_settings s where s.workspace_id = app_workspace_id()
  ), queued as materialized ( -- a long session has a row a window
    select e.source_item_id as id, min(e.created_at) as since,
           row_number() over (order by e.source_item_id) as nth, count(*) over () as total
      from extractions e
     where e.workspace_id = app_workspace_id() and e.state = 'queued'
     group by e.source_item_id
  ), found as (
    select q.nth, q.total
      from queued q
     cross join lateral (select 1 from source_items si where si.id = q.id and si.kind = 'session'
                         offset 0) si
     limit exact_below()
  ), oldest as ( -- no row is older than its session, so the first one of a session is the oldest wait
    select greatest(si.created_at, q.since) as since
      from (select * from queued order by since offset 0) q
     cross join lateral (select si.created_at from source_items si
                          where si.id = q.id and si.kind = 'session' offset 0) si
     limit 1
  ), unqueued as ( -- a session is here or above: this one has no extraction row
    -- A bound known before the scan, so it is a condition of the index; null while learning is off.
    select si.created_at as since
      from source_items si
     where si.workspace_id = app_workspace_id()
       and si.kind = 'session' and si.outcomes_at is null
       and si.created_at >= (select greatest(s.enabled_at, now() - interval '7 days')
                               from loop_settings s
                              where s.workspace_id = app_workspace_id() and s.enabled)
       and (si.folder_node_id is null or exists (
             select 1 from nodes f
              where f.workspace_id = si.workspace_id and f.id = si.folder_node_id
                and f.deleted_at is null))
       and not exists (select 1 from extractions e
                        where e.workspace_id = si.workspace_id and e.source_item_id = si.id)
  )
  select
    (select updated_at from settings where enabled and paused_reason = 'endpoint'),
    (select endpoint_failed_at from settings where enabled),
    (select counted(count(*), max(f.nth), max(f.total)) from found f)
      + (select count(*)::integer from unqueued),
    least((select since from oldest), (select min(since) from unqueued)),
    (select min(created_at) from workspaces)
$$;

revoke execute on function status_facts() from public;
grant execute on function status_facts() to onebrain_app;
