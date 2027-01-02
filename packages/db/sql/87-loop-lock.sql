-- Task 32 (loop): an admin locks a file or a folder for the learning loop (spec, "Additions of
-- 14 Nov", 6). On a locked node and on everything under it the loop records no target, drafts
-- nothing, and supersedes its pending proposals at its next tick. One row per node an admin locked;
-- a node is locked when it or a folder above it has a row (loop_locked). Safe to run again.
--
-- A table made here, not in schema.ts, like embedding_settings (60-embedding-settings.sql): the
-- loop's tasks after the first add no numbered migration.

-- No id: a node is locked once (the primary key) and a lock is named by its node. locked_by has no
-- foreign key, like grants.grantee_id: a lock stays when the person who made it leaves, and the
-- audit event says who it was. Deleting the node or the workspace takes the lock with it.
create table if not exists loop_locks (
  workspace_id uuid not null references workspaces (id) on delete cascade,
  node_id uuid not null,
  locked_by uuid not null,
  created_at timestamptz not null default now(),
  constraint loop_locks_pkey primary key (workspace_id, node_id),
  constraint loop_locks_node_fk foreign key (workspace_id, node_id)
    references nodes (workspace_id, id) on delete cascade
);

select onebrain_deploy.row_security('loop_locks');

-- Workspace admins read their workspace's locks and add one in their own name (POST loop/locks).
-- Nobody else sees a row. Removing one is loop_unlock's, below.
select onebrain_deploy.policy('loop_locks', 'loop_locks_app', $ddl$
create policy loop_locks_app on loop_locks for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select is_workspace_admin()))
  with check (workspace_id = (select app_workspace_id()) and (select is_workspace_admin())
              and locked_by = (select app_principal_id()))
$ddl$);

-- 0000's default privileges give onebrain_app and onebrain_worker all four on a new table. The API
-- reads and adds; nobody updates; only loop_unlock deletes. The worker never reads a lock, and the
-- loop reads them only through loop_locked.
revoke all on loop_locks from onebrain_app, onebrain_worker, onebrain_loop;
grant select, insert on loop_locks to onebrain_app;

-- Whether the loop must keep away from a node: the node or a folder above it is locked. False for a
-- node that is not in the transaction's workspace. One probe of the primary key per level.
create or replace function loop_locked(p_node uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from nodes n
      join loop_locks l
        on l.workspace_id = n.workspace_id and l.node_id = any (array_append(n.ancestors, n.id))
     where n.workspace_id = app_workspace_id() and n.id = p_node)
$$;

-- An admin's unlock. Deletes the node's own lock, and gives the target search a second look at the
-- memories it may have passed over while the lock stood: those created since the lock was made and
-- those looked at since then. Rows that exist stay as they are (the search inserts with on conflict
-- do nothing), so a considered or cited row is not revived. Only live memories from after the loop
-- was switched on: older ones are the first pass's. Answers how many memories were opened again, or
-- null when the node has no lock of its own (a lock on a folder above it is lifted at that folder).
-- Raises OB403 for anyone but a workspace admin. A definer, because the admin's own role may not
-- touch a memory it cannot read.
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
     and m.created_at >= (select s.enabled_at from loop_settings s where s.workspace_id = v_ws);
  get diagnostics v_opened = row_count;
  return v_opened;
end $$;

revoke execute on function loop_locked(uuid), loop_unlock(uuid) from public;
-- loop_locked: the tick and the loop's jobs, inside withLoop.
grant execute on function loop_locked(uuid) to onebrain_loop;
-- loop_unlock: unlockForLoop, in the admin's own transaction.
grant execute on function loop_unlock(uuid) to onebrain_app;
