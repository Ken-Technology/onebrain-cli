-- Replaced: 100-key-pause-daily.sql now holds the body of note_key_guard_event that runs (hardening 21).
--
-- Hardening 17: a call in flight when its key is paused. The call signed in before the pause, so
-- requireScope let it through, and note_key_guard_event (91-key-pause.sql) refused it with OB403:
-- the API answered 403 forbidden and recorded access.denied. Nothing was applied, so the pause
-- held, but the answer was wrong. This file replaces the function with the same body and a
-- refusal of its own for a paused key: SQLSTATE OBPAU (SQLSTATE_KEY_PAUSED in
-- packages/domain/src/errors.ts), with paused_at in DETAIL as ISO 8601 in UTC to the millisecond,
-- the form the API shows. countGuardEvent (packages/domain/src/files/guard.ts) turns it into
-- 403 key_paused, the answer of a call that arrives after the pause, and no access.denied.
-- Every other refusal stays OB403. Safe to run again.
-- Dropped first: 100-key-pause-daily.sql's answers text, and a return type cannot be replaced.
drop function if exists note_key_guard_event(text);
create or replace function note_key_guard_event(p_key_id text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_agent uuid;
  v_paused timestamptz;
  v_events timestamptz[];
  v_pause boolean;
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
     where e > now() - interval '10 minutes'
     order by e);
  v_pause := cardinality(v_events) >= 3;
  update agent_keys
     set guard_events = v_events,
         paused_at = case when v_pause then now() end,
         pause_reason = case when v_pause then 'large_deletions' end
   where key_id = p_key_id and workspace_id = app_workspace_id();
  return v_pause;
end $$;

revoke execute on function note_key_guard_event(text) from public;
grant execute on function note_key_guard_event(text) to onebrain_app;
