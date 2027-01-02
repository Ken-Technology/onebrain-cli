-- sql/442-readable-new-nodes.sql, word for word as it was live before #1172 edited it in place (DEV-35179),
-- without the comment at its head. readable-rollback.test.ts deploys it, and then the file as it is now,
-- to see that an edit in place gives a live server what a new database has.
create table if not exists access_new_nodes (
  seq bigint generated always as identity primary key,
  node_ids uuid[] not null
) with (vacuum_truncate = false);

select onebrain_deploy.row_security('access_new_nodes');

-- Nobody reads or writes it but the definer functions below.
select onebrain_deploy.policy('access_new_nodes', 'access_new_nodes_app', $ddl$
create policy access_new_nodes_app on access_new_nodes for select to onebrain_app using (false)
$ddl$);

revoke all on access_new_nodes from onebrain_app, onebrain_worker, onebrain_loop;

-- 440's, and it deletes the notes it sees: the row it leaves ends every set that had not seen them.
create or replace function access_change_noted() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_seq bigint;
begin
  if exists (select 1 from access_changes c
              where c.xid = pg_current_xact_id() and c.began = transaction_timestamp()) then
    return;
  end if;
  insert into access_changes default values returning seq into v_seq;
  if current_setting('transaction_isolation') = 'read committed' then
    delete from access_changes c
     where c.seq in (select o.seq from access_changes o where o.seq <> v_seq for update skip locked);
    delete from access_new_nodes a
     where a.seq in (select o.seq from access_new_nodes o for update skip locked);
  end if;
end $$;

create or replace function access_nodes_added() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_nodes uuid[];
begin
  if exists (select 1 from nodes_added n where n.deleted_at is not null or n.access = 'restricted') then
    perform access_change_noted();
    return null;
  end if;
  v_nodes := array(select n.id from nodes_added n limit 65);
  if cardinality(v_nodes) > 64 or (select count(*) from access_new_nodes) >= 128 then
    perform access_change_noted();
  elsif cardinality(v_nodes) > 0 then
    insert into access_new_nodes (node_ids) values (v_nodes);
  end if;
  return null;
end $$;
revoke execute on function access_change_noted(), access_nodes_added() from public;

select onebrain_deploy.trigger('nodes', 'nodes_access_added', $ddl$
create trigger nodes_access_added after insert on nodes
  referencing new table as nodes_added
  for each statement execute function access_nodes_added()
$ddl$);

-- 440's, without its insert.
select onebrain_deploy.trigger('nodes', 'nodes_access_changed', $ddl$
create trigger nodes_access_changed
  before delete or truncate
      or update of id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                   visibility, access, write_policy, deleted_at, created_at
  on nodes for each statement execute function access_changed()
$ddl$);

-- 440's, but for which rows it deletes besides the caller's own older ones: those with another state
-- (a name without its caller and its notes), which no statement finds once access has changed.
create or replace function readable_kept_store(p_caller text, p_name text, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_state text := split_part(substr(p_name, length(p_caller) + 1), ' new ', 1) || ' new ';
  v_id bigint;
begin
  if pg_stat_get_dead_tuples((select c.reltoastrelid from pg_class c
                               where c.oid = 'readable_kept'::regclass)) > 128000 then
    return;
  end if;
  if not pg_try_advisory_xact_lock(35560, hashtext(p_name)) then
    return;
  end if;
  if exists (select 1 from readable_kept k where k.caller = p_caller and k.name = p_name) then
    return;
  end if;
  insert into readable_kept (caller, name, ids) values (p_caller, p_name, p_ids) returning id into v_id;
  delete from readable_kept k
   where k.id in (select o.id from readable_kept o
                   where o.id < v_id
                     and (o.caller = p_caller or not starts_with(o.name, o.caller || v_state))
                   order by o.id limit 4 for update skip locked);
end $$;

-- A kept set with the nodes in it that were made since, for the caller of this transaction. Those the
-- caller may not read, those of another workspace and those that are gone again add nothing.
create or replace function readable_with_new(p_ids uuid[], p_new uuid[]) returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_all uuid[] := '{}';
  v_at integer := 0;
  v_to integer;
  v_id uuid;
begin
  for v_id in
    select n.id from nodes n
     where n.id = any (p_new) and n.workspace_id = app_workspace_id()
       and access_level(n.id, n.ancestors, n.visibility::text, n.owner_principal_id, n.access::text,
                        n.deleted_at is not null) is not null
     order by n.id
  loop
    v_to := width_bucket(v_id, p_ids);
    v_all := v_all || p_ids[v_at + 1:v_to] || v_id;
    v_at := v_to;
  end loop;
  return v_all || p_ids[v_at + 1:];
end $$;

-- 440's, with the notes in the name and in what it does with a set it finds. The parts of a name that
-- a set must have to be found at all are v_name, as there.
create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_sorted';
  v_keep text := coalesce(nullif(current_setting('app.readable_keep', true), ''), 'shared');
  v_until text := coalesce(current_setting('app.readable_per_request', true), '');
  v_request boolean := v_until = 'on' or (v_until = 'changes' and v_keep not in ('shared', 'transaction'));
  v_open boolean;
  v_caller text;
  v_name text;
  v_notes text;
  v_key text;
  v_seen bigint[];
  v_new uuid[] := '{}';
  v_ids uuid[];
begin
  if current_setting('app.readable_said', true) is distinct from v_keep then
    raise log 'readable sets: %', case v_keep
      when 'shared' then 'kept until access changes, for all connections (app.readable_keep is not set)'
      when 'transaction' then 'kept until access changes, for one transaction (app.readable_keep = transaction)'
      else 'worked out again after every commit, as before DEV-35560 (app.readable_keep = ' || v_keep || ')' end;
    perform set_config('app.readable_said', v_keep, false);
  end if;
  if current_setting('app.readable_written', true) = 'on' then
    return readable_node_ids_now();
  end if;
  if v_keep in ('shared', 'transaction') then
    v_caller := app_workspace_id()::text || ' ' || app_acts_as()::text ||
      case when app_board() then ' board' else '' end;
    -- Null for a transaction that has changed access itself.
    select v_caller || ' ' ||
           case when bool_or(c.xid = pg_current_xact_id_if_assigned() and c.began = transaction_timestamp())
                then null
                else md5(pg_get_functiondef('readable_node_ids_now()'::regprocedure)
                         || pg_get_functiondef('app_workspace_id()'::regprocedure)
                         || pg_get_functiondef('app_acts_as()'::regprocedure)
                         || pg_get_functiondef('app_board()'::regprocedure)
                         || pg_get_functiondef('board_role(text)'::regprocedure)
                         || pg_get_functiondef('access_level(uuid,uuid[],text,uuid,text,boolean)'::regprocedure)
                         || pg_get_functiondef('readable_with_new(uuid[],uuid[])'::regprocedure))
                     || ' ' || pg_relation_filenode('nodes') || ',' || pg_relation_filenode('grants')
                     || ',' || pg_relation_filenode('group_members')
                     || ',' || pg_relation_filenode('workspace_members')
                     || ' ' || coalesce(string_agg(c.seq::text, ',' order by c.seq), '')
           end || ' new '
      into v_name
      from access_changes c;
    select coalesce(string_agg(a.seq::text, ',' order by a.seq), '') into v_notes from access_new_nodes a;
    v_key := case when v_request then v_caller || ' request' else 'kept ' || v_name || v_notes end;
  else
    v_key := app_workspace_id()::text || ' ' || app_acts_as()::text || ' ' ||
      case when v_request then 'request' else pg_current_snapshot()::text end;
  end if;
  v_open := exists (select 1 from pg_cursors where name = 'readable_node_ids_sorted');
  if v_open and current_setting('app.readable_sorted_key', true) = v_key then
    fetch first from v_kept into v_ids;
    return v_ids;
  end if;
  if v_key is null or (v_keep in ('shared', 'transaction') and v_name is null) then
    -- No workspace or no caller, or a transaction that has changed access: nothing to keep.
    return readable_node_ids_now();
  end if;
  if v_keep = 'shared' then
    -- The slice makes a copy in memory: the stored value would be read from the table at every use.
    select k.ids[1:], string_to_array(substr(k.name, length(v_name) + 1), ',')::bigint[]
      into v_ids, v_seen
      from readable_kept k
     where k.caller = v_caller and starts_with(k.name, v_name)
     order by k.id desc limit 1;
  end if;
  if v_ids is not null then
    v_new := array(select unnest(a.node_ids) from access_new_nodes a where a.seq <> all (v_seen) limit 101);
    if cardinality(v_new) > 100 then
      v_ids := null;
    elsif cardinality(v_new) > 0 then
      v_ids := readable_with_new(v_ids, v_new);
    end if;
  end if;
  -- Stored when it was computed, or when so many were looked at that the next one is spared more than
  -- a store takes.
  if v_ids is null or cardinality(v_new) > 24 then
    v_ids := coalesce(v_ids, readable_node_ids_now());
    if v_keep = 'shared' and current_setting('transaction_read_only') = 'off'
       and current_setting('transaction_isolation') = 'read committed'
       and current_setting('app.readable_stored', true) is distinct from 'on' then
      perform readable_kept_store(v_caller, v_name || v_notes, v_ids);
      perform set_config('app.readable_stored', 'on', true);
    end if;
  end if;
  if v_open then
    close v_kept;
  end if;
  -- The key names the cursor's set only once the set is in it.
  perform set_config('app.readable_sorted_key', '', true);
  open v_kept scroll for select v_ids;
  perform set_config('app.readable_sorted_key', v_key, true);
  return v_ids;
end
$$;

revoke execute on function readable_kept_store(text, text, uuid[]), readable_with_new(uuid[], uuid[]),
  readable_node_ids() from public;
grant execute on function readable_node_ids() to onebrain_app;
