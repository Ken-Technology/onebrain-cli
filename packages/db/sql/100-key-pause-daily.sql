-- Hardening 21 (AMEM-90): a second, daily window on the large-deletion guard. A key is paused at
-- its 50th counted event inside 10 minutes or at its 1,000th inside 24 hours, so a key that
-- deletes one file every minute does not go on all day. This file replaces note_key_guard_event
-- (99-key-pause-state.sql's, which replaced 91-key-pause.sql's) and keeps everything its body did:
-- the row lock, OB403 for any key but the caller's own, OBPAU with paused_at in DETAIL for a key
-- that is already paused, and the grants. guard_events keeps the key's events of the last 24
-- hours, which the daily count needs one by one as they age out: at most 1,000 (about 8 kB),
-- since the 1,000th pauses and a resume empties it. The event that reaches either number is
-- stored and pauses the key; the caller does not apply it.
--
-- DEV-14240 raised the numbers from 3 and 30: a team's agents can share one key, and a correction
-- of a stale memory is a forget, which counts, so three corrections from different sessions in ten
-- minutes paused every agent of a team. Edited in place: migrate runs every file again when any
-- file changed (packages/db/src/migrate.ts), so the next deploy replaces the live body.
--
-- It answers which window paused the key: 'burst' (50 in 10 minutes, also when both trip at once)
-- or 'daily' (1,000 in 24 hours), and null when this event paused nothing. countGuardEvent
-- (packages/domain/src/files/guard.ts) puts that window's numbers on key.pause. 50, 10, 1000 and
-- 24 are GUARD_BURST_EVENTS, GUARD_WINDOW_MINUTES, GUARD_DAILY_EVENTS and GUARD_DAILY_WINDOW_HOURS
-- there; change them together (packages/domain/test/key-pause.test.ts fails when they differ).
--
-- The function answered a boolean before, and create or replace cannot change a return type, so
-- it is dropped first. 91- and 99- drop it the same way before they create theirs: every migrate
-- runs all three, and this one, the last, is the body that runs. Safe to run again.
drop function if exists note_key_guard_event(text);
create or replace function note_key_guard_event(p_key_id text) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_agent uuid;
  v_paused timestamptz;
  v_events timestamptz[];
  v_window text;
begin
  select k.agent_principal_id, k.paused_at, k.guard_events
    into v_agent, v_paused, v_events
    from agent_keys k
   where k.key_id = p_key_id and k.workspace_id = app_workspace_id()
     for update;
  if not found or v_agent is distinct from app_principal_id() then
    raise exception 'a key counts only its own events' using errcode = 'OB403';
  end if;
  if v_paused is not null then
    raise exception 'the key is paused' using errcode = 'OBPAU',
      detail = to_char(v_paused at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  end if;
  v_events := array(
    select e from unnest(v_events || now()) as e
     where e > now() - interval '24 hours'
     order by e);
  v_window := case
    when (select count(*) from unnest(v_events) as e
           where e > now() - interval '10 minutes') >= 50 then 'burst'
    when cardinality(v_events) >= 1000 then 'daily'
  end;
  update agent_keys
     set guard_events = v_events,
         paused_at = case when v_window is not null then now() end,
         pause_reason = case when v_window is not null then 'large_deletions' end
   where key_id = p_key_id and workspace_id = app_workspace_id();
  return v_window;
end $$;

revoke execute on function note_key_guard_event(text) from public;
grant execute on function note_key_guard_event(text) to onebrain_app;
