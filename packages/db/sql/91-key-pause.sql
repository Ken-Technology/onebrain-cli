-- Replaced: 99-key-pause-state.sql replaces note_key_guard_event below; the body there is the one that runs.
-- Replaced again: 100-key-pause-daily.sql now holds the body of note_key_guard_event that runs (hardening 21).
--
-- Pausing an agent key (hardening, AMEM-103). A key that makes three large deletions or deletes of
-- files within 10 minutes is paused: it still reads and searches, and writes nothing until a
-- workspace admin resumes it. This file adds the three columns; the functions that set and clear
-- them follow below them (task 08). The columns come from this file, not from a Drizzle migration,
-- because the loop holds the next migration numbers: packages/db/src/schema.ts does not list them.
--
--   paused_at     when the key was paused; null while it is not.
--   pause_reason  why: 'large_deletions', the one reason; null while the key is not paused.
--   guard_events  the times of the key's counted events in the last 10 minutes.
--
-- The app role reads them with the rest of the row and never sets them: refuse_agent_key_change
-- (22-agent-owners.sql) lets onebrain_app change a key only by revoking it.
--
-- Safe to run again: a later run finds each column by name and skips it, its check included.
-- Guarded, like 85-improvement-edits.sql: a bare "add column if not exists" takes the table's
-- exclusive lock on every migrate, also when there is nothing to add (DEV-14240).
do $$
begin
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'agent_keys'
         and column_name in ('paused_at', 'pause_reason', 'guard_events')) < 3 then
    alter table agent_keys
      add column if not exists paused_at timestamptz,
      add column if not exists pause_reason text
        constraint agent_keys_pause_reason_check
        check (pause_reason is null or pause_reason = 'large_deletions'),
      add column if not exists guard_events timestamptz[] not null default '{}';
  end if;
end $$;

-- The functions of the large-deletion guard (AMEM-103). The domain's side is
-- packages/domain/src/files/guard.ts. Safe to run again.

-- The pause of one key, read at sign-in right after touch_agent_key. Like resolve_agent_key
-- (21-agent-keys.sql) it runs before any workspace is set, so it is keyed by the key id alone,
-- which is unique across workspaces, and it returns the two pause columns and nothing else. A
-- separate function, because resolve_agent_key's return type cannot change from a later file.
create or replace function agent_key_pause(p_key_id text)
  returns table (paused_at timestamptz, pause_reason text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select k.paused_at, k.pause_reason from agent_keys k where k.key_id = p_key_id
$$;

-- Counts one guard event (a held or applied large deletion, or a delete of a file) for the
-- caller's own key: the key's agent must be the calling principal. Appends now(), drops entries
-- older than 10 minutes, and when 3 remain pauses the key. True when this call paused it. The row
-- is locked, so events that arrive together are counted one after the other. A key that is
-- already paused is refused: a call that signed in before the pause must not get through after
-- it. 3 and 10 are GUARD_BURST_EVENTS and GUARD_WINDOW_MINUTES in files/guard.ts.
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
    raise exception 'the key is paused' using errcode = 'OB403';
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

-- Lifts the pause: a workspace admin only, not the agent's owner. Clears the three columns. A
-- key of another workspace, or none, changes nothing.
create or replace function resume_agent_key(p_key_id text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin resumes a key' using errcode = 'OB403';
  end if;
  update agent_keys
     set paused_at = null, pause_reason = null, guard_events = '{}'
   where key_id = p_key_id and workspace_id = app_workspace_id();
end $$;

revoke execute on function agent_key_pause(text), note_key_guard_event(text),
  resume_agent_key(text) from public;
grant execute on function agent_key_pause(text), note_key_guard_event(text),
  resume_agent_key(text) to onebrain_app;
