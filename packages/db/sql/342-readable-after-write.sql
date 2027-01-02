-- Replaced: 437-readable-version-bump.sql replaces the trigger on nodes below. An update that sets
-- only current_version and updated_at, a file's new version, no longer marks the transaction.
--
-- DEV-17160: the caller's readable set kept after the transaction writes. 102-readable-once.sql keeps
-- the set for the statements of one snapshot, and 255-stier-latency.sql for one request, but only
-- until the transaction has an id: a transaction that has written sees its own rows, which the
-- snapshot does not name, so every call computed the set again. That is every policy of every
-- statement, about 13 ms and three scans of nodes each at 4,100 nodes: a memory read back after it
-- was written took 47 ms instead of 26 ms.
--
-- The set is made of four tables only: nodes, grants, group_members and workspace_members
-- (readable_node_ids_now, 102). A write to any other table (a memory, its chunks, a usage or an
-- audit event) leaves it as it was. So a statement trigger on each of the four marks the transaction
-- (app.readable_written) before the statement changes its first row, and from then on every call
-- computes, as every call did once the transaction had an id. Until the mark the transaction has
-- changed none of the four, so the snapshot names what the set is made of exactly, as it does for a
-- transaction that has not written at all, and the set is kept as before: by snapshot, or by request
-- with app.readable_per_request. That one too now computes again after the transaction changes
-- access itself.
--
-- The mark is a transaction-local setting: a rollback to a savepoint made before it undoes it with
-- the write. A cascade from a foreign key (a group deleted takes its members) runs a statement on the
-- child table, which fires its trigger, and truncate fires it too. Whoever could clear the setting in
-- a session could set app.acts_as there: it gives no new way in. Everything else is 255's function,
-- word for word. Safe to run again.
create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_sorted';
  v_request boolean := coalesce(current_setting('app.readable_per_request', true) = 'on', false);
  v_open boolean;
  v_key text;
  v_ids uuid[];
begin
  if current_setting('app.readable_written', true) = 'on' then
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

-- Not a definer: any role may set its own transaction's setting, and the trigger fires for every role.
create or replace function readable_written() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform set_config('app.readable_written', 'on', true);
  return null;
end $$;
revoke execute on function readable_written() from public;

do $$
declare
  t text;
begin
  foreach t in array array['nodes', 'grants', 'group_members', 'workspace_members'] loop
    perform onebrain_deploy.trigger(t, t || '_readable_written', format(
      'create trigger %I before insert or update or delete or truncate on %I for each statement execute function readable_written()',
      t || '_readable_written', t));
  end loop;
end $$;
