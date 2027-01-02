-- DEV-35560: the caller's readable set is kept until access changes, for every connection.
-- 342-readable-after-write.sql keeps the set for the statements of one snapshot. A snapshot ends
-- with every transaction that commits anywhere on the server (an audit event, a usage row, a queue
-- poll), so on a busy server each statement behind a read policy computed the set again, at 25 ms
-- for 31,000 nodes and more with every node: the largest single cost of a busy server's database.
--
-- Nothing here changes who reads what, or when a change to access counts: a statement reads with
-- the set its own snapshot gives, as before. What changes is where that set comes from. A set is
-- a function of what readable_node_ids_now() (102) reads, and of nothing else:
--   a. three settings: app.workspace_id, app.acts_as and app.board;
--   b. its own text and that of the four functions it calls, which read those settings;
--   c. the rows of four tables: nodes, grants, group_members and workspace_members. Of nodes the
--      columns id, workspace_id, deleted_at, access, ancestors, visibility, owner_principal_id
--      and kind.
-- (db/test/readable-kept.test.ts reads this list from the functions' own text and fails when one
-- of them reads anything else.) A kept set carries a name made of all of it, and a statement takes
-- a kept set only under the name it works out itself, from its own snapshot. Two statements with
-- one name would compute the same set, so the second may take the first one's.
--
-- 1. access_changes says c.: a transaction adds a row of its own here before it commits a change to
--    one of the four tables. Its row commits with its change, in one moment. It also deletes the
--    rows it sees of transactions before it, so the table stays at a few rows. So the rows a
--    snapshot sees name the transactions it sees that changed access: a snapshot that sees one more
--    such transaction sees that one's row, or the row of a later one that deleted it, and neither
--    was there before. The same rows mean the same access.
--
--    What adds the row: a statement trigger, which fires for every role (the owner and a superuser
--    too), for a truncate, a copy and a foreign key's cascade.
--    - grants, group_members, workspace_members: before any insert, update, delete or truncate.
--    - nodes: before any insert, delete or truncate, and before an update that names any column
--      but current_version and updated_at, as 437-readable-version-bump.sql has it: a file's new
--      version changes nothing the set is made of, and must not end everybody's set twice a
--      second. An update that names those two alone adds the row after it, if it left a row with
--      another value in one of the eight columns of c. than it had (a row trigger that rewrote
--      one, which none does today): the rows are compared, old against new.
--    What fires none: a session with session_replication_role = replica (a superuser's, as the
--    restore of a dump into an empty database), a trigger an owner switched off, and a change of a
--    table's definition that rewrites its rows. The last gives the table a new file, which is in
--    the name (2.). After the first two: `insert into access_changes default values;` as the owner
--    (docs/performance.md, "What the time goes to"). This file uses no kept set for longer than
--    five minutes; 442-readable-new-nodes.sql, which runs after it, has no such limit, so what was
--    missed is missed until the next change to access.
--
--    Rows, not a counter: a counter is one row every writer of the server would wait for until the
--    one before it commits, and a writer that holds another lock meanwhile would deadlock where it
--    did not. An insert waits for nobody, and the delete skips a row another writer holds. A
--    sequence alone would not do either: its number moves when the writer starts, not when it
--    commits, so a reader that computes in between would keep a set from before the change.
--
--    One list for the server, not one per workspace: a definer function may write another
--    workspace's rows than the scope names, so a list per workspace would have to trust each of them.
--    A change in one workspace ends the kept sets of all, which costs each a computation and shows
--    nobody anything.
--
--    xid and began: whose row it is. A transaction that sees a row with its own id and its own
--    start has changed access and not yet committed: it adds no second row, and it neither takes
--    nor leaves a kept set (2.). That is read from the table, not from a setting, so nothing a
--    session sets by hand switches it off, and no row a restore brought from another server is
--    taken for one's own (its start is long past). A rollback to a savepoint made before the
--    change undoes the row with the write.
--
--    The deploy that first makes the triggers takes each of the four tables' exclusive lock for them
--    (onebrain_deploy.trigger), so it waits for every transaction that wrote one without the
--    trigger, and commits them with readable_node_ids() below. No request meets the new function
--    beside a writer that left no row. A rollback to an older image puts 342's function back and
--    leaves the triggers and the tables, which then cost a writer one insert and nothing else.
--
--    vacuum_truncate off: autovacuum gives an emptied table's last pages back under an exclusive
--    lock, which every statement that asks for its set would wait for. The table stays as large as
--    it once grew, a few pages.
--
--    Tables made here, not in schema.ts, like loop_locks (87-loop-lock.sql): the functions below are
--    their only writers and readers, no query of the app names them, so they ship with what uses
--    them, and a Drizzle migration would collide with the journal entries of the other open pull
--    requests. Whoever changes one or its options later does so here with a guarded alter, as
--    341-recompress.sql does, since this create does nothing where the table is.
create table if not exists access_changes (
  seq bigint generated always as identity primary key,
  xid xid8 not null default pg_current_xact_id(),
  began timestamptz not null default transaction_timestamp()
) with (vacuum_truncate = false);

select onebrain_deploy.row_security('access_changes');

-- Nobody reads or writes it but the definer functions below.
select onebrain_deploy.policy('access_changes', 'access_changes_app', $ddl$
create policy access_changes_app on access_changes for select to onebrain_app using (false)
$ddl$);

revoke all on access_changes from onebrain_app, onebrain_worker, onebrain_loop;

-- Every run of these files ends all kept sets: whatever a deploy changed that the name of a set
-- does not say, no set from before it is taken after it. Only where there is a workspace, so a
-- migrated database without one holds no row here: the nightly dump is data only and loads into a
-- freshly migrated database (deploy/backup.sh), where a row this file made would collide with the
-- dump's, as 341-recompress.sql says of its own table. A database without a workspace has no set to end.
insert into access_changes (began)
select transaction_timestamp() where exists (select 1 from workspaces);

-- A definer: the roles that write the four tables hold nothing on access_changes. The delete runs
-- under read committed only: there a row another transaction deleted meanwhile is passed over, where
-- repeatable read would fail the writer's statement (40001). A row left behind is deleted by the
-- next writer.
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
  end if;
end $$;

create or replace function access_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform access_change_noted();
  return null;
end $$;

-- After an update of nodes that named current_version and updated_at alone: a change when the rows
-- are not the ones they were in what the set reads. Compared as two bags of rows, so it needs no
-- column that stays, and two nulls are the same value.
create or replace function access_changed_nodes() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (
    select n.id, n.workspace_id, n.deleted_at, n.access, n.ancestors, n.visibility, n.owner_principal_id, n.kind
      from nodes_after n
    except all
    select o.id, o.workspace_id, o.deleted_at, o.access, o.ancestors, o.visibility, o.owner_principal_id, o.kind
      from nodes_before o) then
    perform access_change_noted();
  end if;
  return null;
end $$;
revoke execute on function access_change_noted(), access_changed(), access_changed_nodes() from public;

do $$
declare
  t text;
begin
  foreach t in array array['grants', 'group_members', 'workspace_members'] loop
    perform onebrain_deploy.trigger(t, t || '_access_changed', format(
      'create trigger %I before insert or update or delete or truncate on %I for each statement execute function access_changed()',
      t || '_access_changed', t));
  end loop;
end $$;

-- The columns are 437's: every column of nodes but current_version and updated_at. A column added
-- to nodes is in neither list: db/test/readable-kept.test.ts fails until it is in one.
select onebrain_deploy.trigger('nodes', 'nodes_access_changed', $ddl$
create trigger nodes_access_changed
  before insert or delete or truncate
      or update of id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                   visibility, access, write_policy, deleted_at, created_at
  on nodes for each statement execute function access_changed()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_access_changed_rows', $ddl$
create trigger nodes_access_changed_rows after update on nodes
  referencing old table as nodes_before new table as nodes_after
  for each statement execute function access_changed_nodes()
$ddl$);

-- 2. readable_kept: the sets that are kept for every connection. The old form of this file kept a
--    set in a cursor of its transaction, which is one request: after each change to access every
--    request computed once, however many shared a caller: every request of a server whose agents
--    share one key, beside an import that adds a file every few seconds. So a set is also kept
--    here, under its name, and the next transaction with that name reads it (2 to 9 ms) where it
--    would compute (25 to 465 ms).
--
--    The name: the workspace, the caller and the board of a.; the text of the
--    five functions of b., as Postgres would run them now (pg_get_functiondef reads the same cache
--    a call does, so a name never says a newer function than the one that then computes); the
--    files of the four tables, which a rewrite, a truncate or a new table changes; and the rows of
--    access_changes the statement's snapshot shows (1.). Null, and then nothing is kept or taken,
--    when a setting or a function is missing or the transaction has a row of its own there.
--    The name is worked out in readable_node_ids() itself (3.), in one statement.
--
--    Who writes a row: readable_node_ids() alone, through readable_kept_store, after it computed
--    the set under that very name, from the same snapshot. Never a transaction that has changed
--    access itself (its name is null), so a set never holds what was not committed. The row counts
--    for others once its transaction commits; one that rolls back leaves none. Only a read
--    committed transaction that may write stores (every request but the export): under repeatable
--    read the delete of the caller's older rows would fail on a row another transaction deleted
--    meanwhile (40001), as in 1. Of several that compute one name at once, one stores (an advisory
--    lock nobody waits for). And a transaction stores once (app.readable_stored, which says only
--    that): one that computes a second time does so because access changed while it ran, and then
--    it changes faster than a request ends, so no other would find the set in time. With a change
--    every 100 ms a file write computed three times and stored three, 9 ms each at 65,000 nodes,
--    for nobody.
--    Who reads a row: readable_node_ids() alone, by the whole name, and here only a row younger than
--    five minutes (442 reads one of any age). The API's, the worker's and the loop's roles hold
--    nothing on the table.
--
--    Unlogged: the sets are worth nothing after a crash, and Postgres empties the table then. Their
--    ids stay out of the WAL. A set is one row of 16 bytes a node, stored as it is (external: ids
--    do not compress), in pieces of 2 kB. A caller's older rows go when it stores a new one, and
--    any row older than ten minutes with the next store of anybody: up to four a store, none that
--    another holds.
--
--    What a store replaces is dead until vacuum takes it, and vacuum takes nothing a transaction
--    older than it could still see: the nightly dump holds one snapshot to its end (deploy/
--    README.md, section 8), and beside an import that changes access every few seconds each
--    caller would leave a megabyte behind each time. So past 128,000 dead pieces, about 256 MB,
--    nothing is stored until autovacuum has caught up: every request computes once meanwhile, as
--    with app.readable_keep = 'transaction'. Read from Postgres's own count of dead rows, which
--    vacuum sets.
--
--    A dump takes the rows along, and a restore loads them (backup.sh dumps data only, into a
--    database the deploy has just made, where this table and access_changes are empty: 1.). A row
--    is taken there when the four tables have the files its name says, as on a server built the
--    same way, and it is right then: the dump is one snapshot, so its kept sets, its
--    access_changes and the four tables agree.
create unlogged table if not exists readable_kept (
  id bigint generated always as identity primary key,
  caller text not null,   -- workspace, caller and board: whose set
  name text not null,     -- what it was computed from (3.)
  ids uuid[] not null,
  kept_at timestamptz not null default clock_timestamp()
) with (vacuum_truncate = false, toast.vacuum_truncate = false);

do $$
begin
  if (select a.attstorage from pg_attribute a
       where a.attrelid = 'readable_kept'::regclass and a.attname = 'ids') <> 'e' then
    alter table readable_kept alter column ids set storage external;
  end if;
end $$;

select onebrain_deploy.index($ddl$
create index if not exists readable_kept_caller_idx on readable_kept (caller)
$ddl$);

select onebrain_deploy.row_security('readable_kept');

select onebrain_deploy.policy('readable_kept', 'readable_kept_app', $ddl$
create policy readable_kept_app on readable_kept for select to onebrain_app using (false)
$ddl$);

revoke all on readable_kept from onebrain_app, onebrain_worker, onebrain_loop;

-- The rows this deploy's own insert into access_changes has ended. It waits for no row a request holds.
delete from readable_kept k
 where k.id in (select o.id from readable_kept o for update skip locked);

-- Keeps a set for the other connections. Volatile, where readable_node_ids() is stable: Postgres
-- lets a stable function call one that writes, and what it wrote is not in the caller's snapshot,
-- which is as it should be here. The lock is the name's, in a class of its own (35560), and is
-- asked for, never waited for.
create or replace function readable_kept_store(p_caller text, p_name text, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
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
                   where o.caller = p_caller and o.id < v_id
                      or o.kept_at < clock_timestamp() - interval '10 minutes'
                   order by o.id limit 4 for update skip locked);
end $$;

-- 3. readable_node_ids(): the set of the statement that asks. In order:
--    - A transaction that 342's trigger marked (it has written one of the four tables itself)
--      computes for every statement, as before.
--    - app.readable_keep = 'snapshot' is 342's function, word for word: the way back without a
--      deploy. Any value this file does not know does the same.
--    - The transaction's own kept set (a cursor and its key, as since 102), when the key is the
--      name this statement works out. A transaction that set app.readable_per_request keeps its
--      set until it ends, as before (search and the memory list, 255).
--    - Else a set another transaction kept under that name (2.), unless app.readable_keep =
--      'transaction'.
--    - Else it computes, keeps the set for its own next statements and stores it for the others.
--    The function is stable, so the name, the kept row and the computation all read the snapshot
--    of the statement that asks.
--
--    The key says "kept", so no set another form's function kept is taken for one of these: a
--    request that is open during the deploy or its rollback computes again. A transaction that
--    keeps its set to its end has the key it had (the caller and "request"), with the board in it.
--
--    app.readable_keep, for every new connection of the API (a superuser, as a custom setting needs
--    one; a connection that is open keeps what it has until the API starts again or closes it,
--    within the hour):
--      alter role onebrain_app set app.readable_keep = 'snapshot';     -- as before this file
--      alter role onebrain_app set app.readable_keep = 'transaction';  -- kept for one transaction
--      alter role onebrain_app reset app.readable_keep;                -- kept for all connections
--    Each connection says once in Postgres's log which of the three it runs, the first time it
--    asks for a set: "readable sets: ..." (LOG, not sent to the client).
create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_sorted';
  v_keep text := coalesce(nullif(current_setting('app.readable_keep', true), ''), 'shared');
  v_request boolean := coalesce(current_setting('app.readable_per_request', true) = 'on', false);
  v_open boolean;
  v_caller text;
  v_name text;
  v_key text;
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
    -- b. and c. of the head of this file. Null for a transaction that has changed access itself.
    select v_caller || ' ' ||
           case when bool_or(c.xid = pg_current_xact_id_if_assigned() and c.began = transaction_timestamp())
                then null
                else md5(pg_get_functiondef('readable_node_ids_now()'::regprocedure)
                         || pg_get_functiondef('app_workspace_id()'::regprocedure)
                         || pg_get_functiondef('app_acts_as()'::regprocedure)
                         || pg_get_functiondef('app_board()'::regprocedure)
                         || pg_get_functiondef('board_role(text)'::regprocedure))
                     || ' ' || pg_relation_filenode('nodes') || ',' || pg_relation_filenode('grants')
                     || ',' || pg_relation_filenode('group_members')
                     || ',' || pg_relation_filenode('workspace_members')
                     || ' ' || coalesce(string_agg(c.seq::text, ',' order by c.seq), '')
           end
      into v_name
      from access_changes c;
    v_key := case when v_request then v_caller || ' request' else 'kept ' || v_name end;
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
    select k.ids[1:] into v_ids from readable_kept k
     where k.caller = v_caller and k.name = v_name
       and k.kept_at > clock_timestamp() - interval '5 minutes'
     order by k.id desc limit 1;
  end if;
  if v_ids is null then
    v_ids := readable_node_ids_now();
    if v_keep = 'shared' and current_setting('transaction_read_only') = 'off'
       and current_setting('transaction_isolation') = 'read committed'
       and current_setting('app.readable_stored', true) is distinct from 'on' then
      perform readable_kept_store(v_caller, v_name, v_ids);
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

revoke execute on function readable_kept_store(text, text, uuid[]), readable_node_ids() from public;
grant execute on function readable_node_ids() to onebrain_app;
