-- access_check_down_since answers only an admin, in SQL too (DEV-33138). Safe to run again.
--
-- 396-access-check-status.sql's function, word for word, with one more condition:
-- access_rules_admin(), a person who is an admin of the transaction's workspace
-- (370-memory-only-tables.sql). The time it answers is when the oldest live memory that still waits
-- for its check was saved, and that memory shows only to the person it came from. Both callers ask
-- for an admin alone (getStatus, packages/domain/src/status.ts, and loop/status), but the function
-- answered whoever the app role ran it for: any member got when another person's waiting memory was
-- saved, and with that, that one waits. Now anybody else gets null, as when nothing waits.
--
-- Same name, arguments, return type and grants: a release from before this file runs over the same
-- database and gets the same column.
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
     and access_rules_active() and access_rules_admin()
$$;

revoke execute on function access_check_down_since() from public;
grant execute on function access_check_down_since() to onebrain_app;
