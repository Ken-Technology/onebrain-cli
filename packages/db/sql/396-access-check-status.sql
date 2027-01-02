-- Both statuses (GET status and loop/status, DEV-32620): since when memories wait for their check
-- against the access rules because its model does not answer, or null. Safe to run again.
--
-- loop_settings.access_down_since alone does not say that: it stays from the last check until the
-- next one, which may be days when nothing is saved. So a live memory has to wait as well, and it
-- waits from when it was saved. Null while learning is off: then nothing asks the model. A definer,
-- as 395-status.sql is, and for the same reason: it answers the caller's workspace, and one time.
create or replace function access_check_down_since() returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(s.access_down_since, waiting.since)
    from loop_settings s
   cross join lateral (
     select a.created_at as since
       from memory_access a
       join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
      where a.workspace_id = s.workspace_id and a.state = 'pending'
        and m.status in ('unreviewed', 'accepted') and m.valid_to is null
      order by a.created_at
      limit 1) waiting
   where s.workspace_id = app_workspace_id() and s.enabled and s.access_down_since is not null
     and access_rules_active()
$$;

revoke execute on function access_check_down_since() from public;
grant execute on function access_check_down_since() to onebrain_app;
