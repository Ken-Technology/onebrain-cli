-- Replaced: 342-readable-after-write.sql replaces readable_node_ids() below. It keeps the set after
-- the transaction's own writes too, and ends it, per request as well, once the transaction writes
-- nodes, grants or members itself.
--
-- Task 55 (D31): the caller's readable set once per request. 102-readable-once.sql keeps the set
-- for the statements of one snapshot. Under load another transaction ends between two
-- statements of a search, the snapshot changes, and the next statement computes the set again
-- (about 100 ms at 20,000 nodes). A transaction that sets app.readable_per_request to 'on'
-- (search/query.ts fullText does, for the search's transaction) keeps the set until it ends: the
-- key leaves the snapshot out, and the transaction's own writes do not end it. What a search shows
-- is then what the caller could read when that statement ran, as if the request had one snapshot;
-- a grant taken back during a search counts from the next request. After fullText a search writes
-- only usage_events (recordUse) and its audit event, which change no one's access; without this,
-- the usage_events insert policy would compute the set again once the insert's first row gave the
-- transaction an id. So a transaction that sets the setting must not change nodes, grants, groups
-- or members after it. Without the setting, a transaction that has written computes the set on
-- every call, as before. Everything else is 102's function, word for word. Safe to run again.
create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_sorted';
  v_request boolean := coalesce(current_setting('app.readable_per_request', true) = 'on', false);
  v_open boolean;
  v_key text;
  v_ids uuid[];
begin
  if pg_current_xact_id_if_assigned() is not null and not v_request then
    return readable_node_ids_now();
  end if;
  v_key := app_workspace_id()::text || ' ' || app_acts_as()::text || ' ' ||
    case when v_request then 'request' else pg_current_snapshot()::text end;
  if v_key is null then  -- no workspace or no caller: nothing to keep
    return readable_node_ids_now();
  end if;
  v_open := exists (select 1 from pg_cursors where name = 'readable_node_ids_sorted');
  if v_open and current_setting('app.readable_sorted_key', true) = v_key then
    fetch first from v_kept into v_ids;
    return v_ids;
  end if;
  if v_open then
    close v_kept;
  end if;
  -- The key names the cursor's set only once the set is in it.
  perform set_config('app.readable_sorted_key', '', true);
  open v_kept scroll for select readable_node_ids_now();
  fetch first from v_kept into v_ids;
  perform set_config('app.readable_sorted_key', v_key, true);
  return v_ids;
end
$$;

revoke execute on function readable_node_ids() from public;
grant execute on function readable_node_ids() to onebrain_app;
