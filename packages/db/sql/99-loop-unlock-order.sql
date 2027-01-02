-- Loop task 46: an admin's unlock locks the memories it opens again in id order first, the order
-- the merge's row locks (loop/merge.ts lockExisting), a source's delete (delete_source,
-- 83-loop-orphans.sql) and a draft (loop/propose/create.ts) take them in. Its one update locked
-- them in whatever order the plan read them, so an unlock and one of those could wait for each
-- other until Postgres ended one of them.
--
-- Replaces 99-loop-unlock-first-enabled.sql's loop_unlock: its rule word for word, with the lock
-- before the update. Runs after that file under the text order and the number order alike. Safe
-- to run again.
create or replace function loop_unlock(p_node uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_since timestamptz;
  v_first timestamptz;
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
  select coalesce(s.first_enabled_at, s.enabled_at) into v_first
    from loop_settings s where s.workspace_id = v_ws;
  -- targeted_at is the worker's clock and created_at the database's: a memory made while the lock
  -- stood is caught by the database's own clock, whatever the worker's says.
  perform 1 from memories m
   where m.workspace_id = v_ws and m.targeted_at is not null
     and (m.created_at >= v_since or m.targeted_at >= v_since)
     and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
     and m.created_at >= v_first
   order by m.id
   for update;
  update memories m set targeted_at = null
   where m.workspace_id = v_ws and m.targeted_at is not null
     and (m.created_at >= v_since or m.targeted_at >= v_since)
     and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
     and m.created_at >= v_first;
  get diagnostics v_opened = row_count;
  return v_opened;
end $$;

revoke execute on function loop_unlock(uuid) from public;
-- unlockForLoop, in the admin's own transaction.
grant execute on function loop_unlock(uuid) to onebrain_app;
