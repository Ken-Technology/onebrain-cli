-- Takes out the acted_ok rows of one request (task 216). No caller since 0.4.0, which records no
-- outcome of a session any more. The function stays for the release that runs while a deploy
-- overlaps it; drop it in a later release.
create or replace function loop_drop_acted_ok(p_request uuid, p_memories uuid[]) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_gone integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('usage-rollup:' || v_ws::text, 0));
  with gone as (
    delete from usage_events e
     where e.workspace_id = v_ws and e.request_id = p_request and e.item_kind = 'memory'
       and e.item_id = any (p_memories) and e.event = 'acted_ok'
    returning e.item_id, e.rolled_at
  ), folded as (
    -- Runs whether or not the select below reads it, as every data-modifying statement in a with.
    update item_usage u set acted_ok = greatest(u.acted_ok - g.n, 0)
      from (select item_id, count(*)::int as n from gone where rolled_at is not null
             group by item_id) g
     where u.workspace_id = v_ws and u.item_kind = 'memory' and u.item_id = g.item_id
    returning u.item_id
  )
  select count(*)::int into v_gone from gone;
  return v_gone;
end $$;

revoke execute on function loop_drop_acted_ok(uuid, uuid[]) from public;
-- The loop, inside withLoop: a worker of the release before 0.4.0 may still call it during a deploy.
grant execute on function loop_drop_acted_ok(uuid, uuid[]) to onebrain_loop;
