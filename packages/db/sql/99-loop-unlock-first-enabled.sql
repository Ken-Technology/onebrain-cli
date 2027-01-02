-- Loop task 45: an admin's unlock opens again the memories made since the loop was first switched
-- on (loop_settings.first_enabled_at, task 37), not only those since the latest switch-on. The
-- target search takes memories from the first switch-on on (tick/find-targets.ts), a memory saved
-- while the loop was off included, so the unlock gives it the same second look.
--
-- Replaces 87-loop-lock.sql's loop_unlock: its rule word for word, with first_enabled_at in place
-- of enabled_at (enabled_at for a row from before that column, as loadLoopState reads it). Safe to
-- run again.
create or replace function loop_unlock(p_node uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_since timestamptz;
  v_opened integer;
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin unlocks a path for the loop' using errcode = 'OB403';
  end if;
  delete from loop_locks l where l.workspace_id = v_ws and l.node_id = p_node
    returning l.created_at into v_since;
  if v_since is null then
    return null;
  end if;
  -- targeted_at is the worker's clock and created_at the database's: a memory made while the lock
  -- stood is caught by the database's own clock, whatever the worker's says.
  update memories m set targeted_at = null
   where m.workspace_id = v_ws and m.targeted_at is not null
     and (m.created_at >= v_since or m.targeted_at >= v_since)
     and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
     and m.created_at >= (select coalesce(s.first_enabled_at, s.enabled_at)
                            from loop_settings s where s.workspace_id = v_ws);
  get diagnostics v_opened = row_count;
  return v_opened;
end $$;

revoke execute on function loop_unlock(uuid) from public;
-- unlockForLoop, in the admin's own transaction.
grant execute on function loop_unlock(uuid) to onebrain_app;
