-- Web wiring, task 08b (DEV-12104): a node always agrees with its parent.
--
-- Row-level security reads nodes.path and nodes.ancestors to decide who sees a node, and a writer
-- builds them from a parent row it read without a lock. A folder move (move_subtree) or a folder
-- delete that commits between that read and the write left the new node with the old place's
-- path and ancestors: readable as it was there, or live under a deleted folder.
--
-- The invariant, for every row of nodes with deleted_at is null:
--   parent_id is null:  path = name, and ancestors = '{}'
--   otherwise:          the row (workspace_id, parent_id) names has deleted_at is null,
--                       path = parent.path || '/' || name, and
--                       ancestors = parent.ancestors || parent.id   (uuid[], top level first)
--
-- nodes_parent_guard checks it after an insert, and after an update that changes parent_id,
-- path, name or ancestors, for the three roles requests and jobs run as. A row that disagrees is
-- refused with SQLSTATE OB409, which the API answers as 409 conflict (fromDatabaseError in
-- packages/domain/src/errors.ts): the caller sends the request again and reads the folder where
-- it is now. It never rewrites the row: the reply would name a path the node is not at.
--
-- When the row is new under its parent (an insert, or a changed parent_id) it first takes the
-- parent's row for key share. That is the lock the foreign key nodes_parent_fk takes for the
-- same statement, so it adds no wait and no lock order the tables did not have. A move and a
-- folder delete hold every row under the folder for update before they change one, so the check
-- waits for them and then reads the parent as they left it. An update that keeps its parent
-- (a rename) takes no lock: the statement holds the row itself, which a move or a delete of any
-- folder above needs before it writes, so the parent it reads is either untouched or committed.
--
-- move_subtree is not checked: it is a definer function, so inside it current_user is
-- onebrain_owner, and it writes rows whose parents change in the same statement. Nothing a
-- request can set switches the check off: the when clauses read the role, the API's role cannot
-- become another one, and no setting is involved. The owner and a superuser (migrations, an
-- operator's repair, test fixtures) are not checked either. A soft delete writes none of the
-- four columns, so it never fires.
--
-- Definer, because the parent can be a row the writer does not see (a grant on a folder under a
-- restricted one). Row triggers with a when clause queue nothing for a row they skip, so
-- move_subtree pays one comparison a row. Creating a trigger takes a lock that waits for every
-- open write to nodes and makes new ones wait behind it, so the wait is capped here as well as
-- by the migration run (packages/db/src/migrate.ts): when it runs out the statement fails with
-- 55P03 and the transaction changes nothing. Creating it reads and rewrites no row. Safe to run
-- again.
create or replace function nodes_parent_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_parent record;
begin
  if new.parent_id is null then
    if new.path is distinct from new.name or cardinality(new.ancestors) <> 0 then
      raise exception 'the folder changed while this was written' using errcode = 'OB409';
    end if;
    return null;
  end if;
  if tg_op = 'INSERT' or new.parent_id is distinct from old.parent_id then
    select p.id, p.path, p.ancestors, p.deleted_at into v_parent
      from nodes p
     where p.workspace_id = new.workspace_id and p.id = new.parent_id
       for key share;
  else
    select p.id, p.path, p.ancestors, p.deleted_at into v_parent
      from nodes p
     where p.workspace_id = new.workspace_id and p.id = new.parent_id;
  end if;
  if not found or v_parent.deleted_at is not null
     or new.path is distinct from v_parent.path || '/' || new.name
     or new.ancestors is distinct from v_parent.ancestors || v_parent.id then
    raise exception 'the folder changed while this was written' using errcode = 'OB409';
  end if;
  return null;
end $$;

-- A trigger runs without its caller holding execute: no role is granted this function.
revoke execute on function nodes_parent_guard() from public;

-- Three seconds for the two triggers, then the wait the run had before, for whatever runs next.
select set_config('onebrain.lock_timeout_before', current_setting('lock_timeout'), true);
select set_config('lock_timeout', '3s', true);

select onebrain_deploy.trigger('nodes', 'nodes_parent_guard_insert', $ddl$
create trigger nodes_parent_guard_insert
  after insert on nodes
  for each row
  when (new.deleted_at is null
        and current_user in ('onebrain_app', 'onebrain_worker', 'onebrain_loop'))
  execute function nodes_parent_guard()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_parent_guard_update', $ddl$
create trigger nodes_parent_guard_update
  after update of parent_id, path, name, ancestors on nodes
  for each row
  when (new.deleted_at is null
        and current_user in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
        and (new.parent_id is distinct from old.parent_id or new.path is distinct from old.path
             or new.name is distinct from old.name or new.ancestors is distinct from old.ancestors))
  execute function nodes_parent_guard()
$ddl$);

select set_config('lock_timeout', current_setting('onebrain.lock_timeout_before'), true);
