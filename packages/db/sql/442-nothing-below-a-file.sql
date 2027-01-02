-- DEV-35560: the database holds that nothing lies below a file. Safe to run again.
--
-- readable_node_ids_now() does not ask what lies below a deleted file (441-deleted-files-no-keys.sql), so
-- a node there would stay readable after the file is deleted. Until this file only application code kept
-- nodes from being there: nodes_parent_guard (102-node-parent-guard.sql) reads the parent's path,
-- ancestors and deleted_at and not its kind, and SQL as onebrain_app could add a node below a file, move
-- one there, or turn a folder that holds nodes into a file.
--
-- "Below a file": a row of nodes, live or deleted, whose parent_id or one of whose ancestors is the id of
-- a file of its workspace. The ancestors, because the readable set goes by them and not by parent_id. Of
-- the three kinds a folder and a skill hold nodes and a file holds none. All of it is refused with
-- SQLSTATE 23514 and nodes_nothing_below_file as the constraint's name.
--
-- For every role, the owner's functions and migrations too (nodes_nothing_below_file):
--   1. a row inserted, or its parent_id or its workspace changed, with a parent or an ancestor that is a
--      file;
--   2. a row whose ancestors are changed to name one, by anybody but onebrain_owner. The owner's own
--      change of ancestors alone is not looked at: that is move_subtree, a definer, which gives every row
--      below a moved folder the ancestors of a folder it checked, 5,000 rows in one statement;
--   3. a node whose kind changes to file. A node is a file from its insert on, or never, also with
--      nothing below it: so a parent that is not a file when 1 reads it can never be one later, and 1
--      needs no lock and no second look at any isolation level. A look for children here would need a
--      lock, and in REPEATABLE READ it would miss a child committed since the snapshot. A kind changes
--      between folder and skill alone (skills/release.ts);
--   4. a node whose id changes. With two rows in one statement a file took the id of a folder that holds
--      nodes, and the foreign key, checked at the statement's end, held. No code changes an id.
--
-- 1 and 2 see the files that are there. A row can also name, among its ancestors, an id that no node
-- has, and a file can be given that id afterwards, or in a transaction that is open beside the row's. So
-- for the three roles requests and jobs run as, a row's ancestors are those of its parent and then the
-- parent, always: every id among them is then a node that holds the row, and no file. nodes_parent_guard
-- holds that for a live row when it is written. What it leaves open (nodes_line_guard):
--   5. a deleted row, which it does not look at: inserted, or its parent_id or ancestors changed, with
--      ancestors that are not its parent's and then the parent. restore_batch brings a deleted row back
--      with the ancestors it has;
--   6. a folder or a skill whose parent_id or ancestors a request changes itself: the rows below it keep
--      the ancestors they had, and those name a folder that can be deleted for good, and its id given to
--      a file. A folder moves through move_subtree, which takes the rows below it along
--      (tree/move.ts); a file, which has none, is moved by an update;
--   7. move_subtree in a transaction that is not read committed (SQLSTATE 0A000, and no constraint's
--      name: it is a call that is refused, not a row). It takes the rows below the folder along by
--      locking them pass after pass until a pass finds no new one (102-move-subtree.sql). In REPEATABLE
--      READ and SERIALIZABLE every pass has the transaction's one snapshot, so a row committed below the
--      folder since then is never seen: it keeps the ancestors of the place the folder left, as in 6.
--      Every request and job is read committed, the default, which nothing here changes.
--
-- For deleted rows as for live ones: a restore clears deleted_at and looks at no parent's kind. Both
-- functions are definers, as the parent can be a row the writer does not see. No application path gets
-- here, so the API answers 500 and logs it: a bug, not a request to send again.
--
-- What it costs: an insert below a folder pays one look by primary key for each of its ancestors, 0.07 ms
-- five folders deep. An update pays only when it changes one of the columns above, so a new version and a
-- rename pay nothing, and each row below a moved folder pays the when clauses of two triggers and no
-- look.
--
-- What is left, and only to a role no request runs as: SQL as onebrain_owner that changes ancestors
-- alone (2); SQL as the owner or a superuser that leaves a row with ancestors its parent does not have
-- (5 and 6 hold the three roles alone) and then gives a file an id from them; and whatever turns the
-- triggers off. A restore does that (deploy/backup.sh dumps with --disable-triggers), so the migrate
-- step looks for nodes below a file on every run, also when no file of this folder changed, and its log
-- names them (nodes_below_files, below).
--
-- Making the four triggers takes the lock of nodes for a moment, once, at the end of the run
-- (00-deploy-helpers.sql), and reads no row.

-- 7 above. This changes the function 102-move-subtree.sql has just made, in the same transaction, and
-- holds no copy of it, as 441 does: that file stays the one place that says how a folder moves. Should
-- it no longer start with the text below, this does nothing and nothing-below-a-file.test.ts fails. So
-- does a second run of this file alone: its own lines stand there then.
do $$
begin
  execute replace(pg_get_functiondef('move_subtree(uuid, uuid, text)'::regprocedure),
                  $was$
begin
  if p_name is null$was$,
                  $now$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'move_subtree needs a read committed transaction: this one is %',
                    current_setting('transaction_isolation')
      using errcode = '0A000';
  end if;
  if p_name is null$now$);
end
$$;

create or replace function nodes_nothing_below_file() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.id <> old.id then
      raise exception 'a node keeps its id'
        using errcode = '23514', table = 'nodes', constraint = 'nodes_nothing_below_file';
    end if;
    if new.kind = 'file' and old.kind <> 'file' then
      raise exception 'a node does not become a file'
        using errcode = '23514', table = 'nodes', constraint = 'nodes_nothing_below_file';
    end if;
  end if;
  if exists (select 1 from nodes p
              where p.workspace_id = new.workspace_id and p.id = any (new.ancestors || new.parent_id)
                and p.kind = 'file') then
    raise exception 'a file holds no other node'
      using errcode = '23514', table = 'nodes', constraint = 'nodes_nothing_below_file';
  end if;
  return null;
end $$;

-- 5 and 6 above. It reads the parent without a lock of its own. For a row that is new under its parent
-- the foreign key, whose trigger runs before this one, holds the parent's row for key share, the lock
-- nodes_parent_guard takes: a move_subtree of a folder above has ended and the parent is read as it left
-- it.
create or replace function nodes_line_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_line uuid[] := '{}';
begin
  if tg_op = 'UPDATE' and new.kind <> 'file' then
    raise exception 'a folder moves through move_subtree'
      using errcode = '23514', table = 'nodes', constraint = 'nodes_nothing_below_file';
  end if;
  if new.parent_id is not null then
    select p.ancestors || p.id into v_line
      from nodes p
     where p.workspace_id = new.workspace_id and p.id = new.parent_id;
  end if;
  if new.ancestors is distinct from v_line then
    raise exception 'a deleted node has the ancestors of its parent'
      using errcode = '23514', table = 'nodes', constraint = 'nodes_nothing_below_file';
  end if;
  return null;
end $$;

-- A trigger runs without its caller holding execute: no role is granted these functions.
revoke execute on function nodes_nothing_below_file(), nodes_line_guard() from public;

select onebrain_deploy.trigger('nodes', 'nodes_nothing_below_file_insert', $ddl$
create trigger nodes_nothing_below_file_insert
  after insert on nodes
  for each row
  when (new.parent_id is not null or cardinality(new.ancestors) > 0)
  execute function nodes_nothing_below_file()
$ddl$);

-- current_user is read here and not in the function, where it is the function's owner. Inside
-- move_subtree it is onebrain_owner, as for nodes_parent_guard.
select onebrain_deploy.trigger('nodes', 'nodes_nothing_below_file_update', $ddl$
create trigger nodes_nothing_below_file_update
  after update of id, workspace_id, parent_id, kind, ancestors on nodes
  for each row
  when (new.id <> old.id
        or new.workspace_id <> old.workspace_id
        or new.parent_id is distinct from old.parent_id
        or (new.kind = 'file' and old.kind <> 'file')
        or (new.ancestors is distinct from old.ancestors and current_user <> 'onebrain_owner'))
  execute function nodes_nothing_below_file()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_line_guard_insert', $ddl$
create trigger nodes_line_guard_insert
  after insert on nodes
  for each row
  when (new.deleted_at is not null
        and current_user in ('onebrain_app', 'onebrain_worker', 'onebrain_loop'))
  execute function nodes_line_guard()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_line_guard_update', $ddl$
create trigger nodes_line_guard_update
  after update of parent_id, ancestors on nodes
  for each row
  when (current_user in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
        and (new.kind <> 'file' or new.deleted_at is not null)
        and (new.parent_id is distinct from old.parent_id
             or new.ancestors is distinct from old.ancestors))
  execute function nodes_line_guard()
$ddl$);

-- The rows that lie below a file all the same: from before the guard, or loaded with the triggers off.
-- They stop no deploy and stay as they are, and each can be renamed, moved out and deleted. The migrate
-- step asks on every run (migrate.ts) and logs each such node, at any depth, with the nearest file above
-- it, by id and never by name or path: the first p_limit of them, and how many there are. It only
-- reads: 0.3 to 0.4 s at 131,000 nodes with the look for rows to repair below, and 0.8 to 1.1 s when no
-- parallel worker is free. By hand, as a role that sees every row:
--   select * from nodes_below_files();
--
-- A row whose ancestors are an array of arrays ('{{a,b}}'), which the owner, a superuser and a restore
-- can write, is read as the ids it holds: `ancestors || parent_id` fails on one (SQLSTATE 22000), and
-- that failed every deploy until the row was repaired. Its ids are taken through text and not with
-- array(select unnest(ancestors)): a subquery here ends the parallel scan, and the look then takes twice
-- as long for every database, with or without such a row. Should the look fail all the same, the
-- migrate step logs that and goes on: a look stops no deploy.
create or replace function nodes_below_files(p_limit integer default 100)
returns table (found integer, nodes text)
language sql stable set search_path = public, pg_temp as $$
  select count(*)::int,
         string_agg(b.id || ' below ' || b.file_id, ', ' order by b.id) filter (where b.nth <= p_limit)
    from (select d.id, d.file_id, row_number() over (order by d.id) as nth
            from (select distinct on (c.id) c.id, f.id as file_id
                    from nodes c
                   cross join lateral unnest(
                           case when array_ndims(c.ancestors) > 1
                                then string_to_array(array_to_string(c.ancestors, ','), ',')::uuid[]
                                else c.ancestors end || c.parent_id) above(id)
                    join nodes f on f.workspace_id = c.workspace_id and f.id = above.id and f.kind = 'file'
                   order by c.id, cardinality(f.ancestors) desc) d) b
$$;

revoke execute on function nodes_below_files(integer) from public;

-- Those rows, below a file or not: the migrate step logs them beside the others, by id, as rows to
-- repair. Nothing but SQL past the application writes one, and `ancestors || parent_id` fails on it, as
-- this look did. To repair one, as onebrain_owner, parents before the rows below them: its ancestors
-- are its parent's and then the parent, and '{}' for a node at the top:
--   update nodes c set ancestors = p.ancestors || p.id
--     from nodes p where p.id = c.parent_id and c.id = '<id>';
create or replace function nodes_ancestors_to_repair(p_limit integer default 100)
returns table (found integer, nodes text)
language sql stable set search_path = public, pg_temp as $$
  select count(*)::int, string_agg(b.id::text, ', ' order by b.id) filter (where b.nth <= p_limit)
    from (select c.id, row_number() over (order by c.id) as nth
            from nodes c
           where array_ndims(c.ancestors) > 1) b
$$;

revoke execute on function nodes_ancestors_to_repair(integer) from public;
