-- Task 17: key revoke and workspace delete. Safe to run again.
--
-- The domain functions check the caller first (requireAdmin); lifecycle_check_admin is a second
-- wall. It raises OB403 (SQLSTATE_FORBIDDEN in packages/domain/src/errors.ts), which the API
-- answers as 403 forbidden.

-- Raises unless p_workspace is the transaction's workspace and the caller is a person who is an
-- admin of it, and no board (app_board, 01-settings.sql). Called only by the two functions below,
-- which run as onebrain_owner, its owner.
create or replace function lifecycle_check_admin(p_workspace uuid) returns void
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  if app_board() or not exists (
    select 1
      from workspace_members m
      join principals p on p.id = m.principal_id
     where m.workspace_id = p_workspace
       and m.principal_id = app_principal_id()
       and m.role = 'admin'
       and p.kind = 'user'
  ) then
    raise exception 'only a workspace admin may do this' using errcode = 'OB403';
  end if;
end $$;

revoke execute on function lifecycle_check_admin(uuid) from public;

-- Replaced: 350-key-recovery.sql states revoke_workspace_key again and also clears the recovery
-- copy; the body there is the one that runs.
-- The only way to change a workspace key: the app roles may not update workspace_keys, so no
-- request can undo a revoke. Overwriting wrapped_key leaves no copy of it for later backups.
create or replace function revoke_workspace_key(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspace_keys
     set state = 'revoked', wrapped_key = '\x'::bytea
   where workspace_id = p_workspace;
end $$;

revoke execute on function revoke_workspace_key(uuid) from public;
grant execute on function revoke_workspace_key(uuid) to onebrain_app;

-- Removes a workspace and everything in it. Every workspace table's workspace_id and an agent's
-- principals.workspace_id are on delete cascade, and principals.current_workspace_id is on delete
-- set null (schema.ts), so deleting the workspaces row does the rest: its agents (deleted ones
-- too) and their keys go, every person's current workspace is cleared. People, organizations and
-- organization members stay. No role may call it: the two functions below do, after their checks.
create or replace function delete_workspace_rows(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- These five point at principals through owner_principal_id with no action, and an agent of
  -- this workspace may own their rows. Gone first, so the cascade to the agents never meets them.
  delete from chunk_embeddings where workspace_id = p_workspace;
  delete from chunks where workspace_id = p_workspace;
  delete from memories where workspace_id = p_workspace;
  delete from source_items where workspace_id = p_workspace;
  delete from nodes where workspace_id = p_workspace;
  -- Its members' sign-ins from a board, in one order for every workspace that is deleted
  -- (382-board-sign-in.sql). Nothing on a server without a board.
  perform end_board_sign_ins_of_team(p_workspace);
  -- Its kept readable sets (440-readable-until-access-changes.sql): node ids, filed under a caller
  -- that starts with the workspace's id, which later stores would take away only four at a time.
  -- No other workspace's: the id is the whole first word. It waits for no row a store holds, as
  -- that store is deleting it.
  delete from readable_kept k
   where k.id in (select o.id from readable_kept o
                   where starts_with(o.caller, p_workspace::text || ' ') for update skip locked);
  delete from workspaces where id = p_workspace;
end $$;

revoke execute on function delete_workspace_rows(uuid) from public;

-- The delete in one request, as the API ran it before DEV-17155. The API no longer calls it; kept
-- for an API of the release before, which runs until the deploy replaces it.
create or replace function delete_workspace(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  perform delete_workspace_rows(p_workspace);
end $$;

revoke execute on function delete_workspace(uuid) from public;
grant execute on function delete_workspace(uuid) to onebrain_app;

-- DEV-17155: DELETE workspace answers 202 and the worker's workspace-delete job removes it, which
-- takes minutes for a large one. The request, an admin's: the key is revoked as revoke_workspace_key
-- revokes it, so from the commit on the workspace's content can be neither read nor written; it
-- is marked (workspaces.delete_requested_at, kept from the first request), which /v1/me and the
-- worker read; and no person keeps it as their current workspace. Safe to call again.
create or replace function request_workspace_delete(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform revoke_workspace_key(p_workspace); -- lifecycle_check_admin first
  update workspaces set delete_requested_at = coalesce(delete_requested_at, now())
   where id = p_workspace;
  update principals set current_workspace_id = null where current_workspace_id = p_workspace;
end $$;

revoke execute on function request_workspace_delete(uuid) from public;
grant execute on function request_workspace_delete(uuid) to onebrain_app;

-- The job: removes the transaction's workspace only when an admin asked for it. A job names a
-- workspace and anyone who can send one can name any workspace, so one that names a workspace no
-- admin marked deletes nothing and answers false; so does one that finds it gone. The row lock
-- makes a second run wait for the first and then find nothing. No key update, not update: an
-- insert that names the workspace (an audit event of a request still reading it, such as GET on
-- the workspace) takes a key share lock on the row, which "for update" would make wait for the
-- whole delete, minutes, holding an API connection. Only the last statement, the delete of the
-- row itself, makes it wait.
create or replace function delete_requested_workspace(p_workspace uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  perform 1 from workspaces
   where id = p_workspace and delete_requested_at is not null
   for no key update;
  if not found then
    return false;
  end if;
  perform delete_workspace_rows(p_workspace);
  return true;
end $$;

revoke execute on function delete_requested_workspace(uuid) from public;
grant execute on function delete_requested_workspace(uuid) to onebrain_worker;

-- DEV-19275: the marked workspaces whose workspace-delete job is gone. deleteWorkspace sends the
-- job after its commit and pg-boss tries it three times, so a send lost to a restart, or a job
-- that failed all its tries, would leave the workspace marked, its key revoked and its rows
-- unread for good. The 15-minute sweep (chunks/sweep.ts, requeueWorkspaceDeletes in
-- lifecycle/delete.ts) calls this as onebrain_worker and sends each one's job again. Listed: a
-- marked workspace with no workspace-delete job waiting, retrying or running, so a job that only
-- waits, or one pg-boss will retry, is never doubled; and only once its backoff has passed since
-- the mark, or since the sweep last sent its job: 15 minutes, doubled at each resend up to 16
-- hours (15 min x 2^least(resends, 6)), so a job that keeps failing is sent again ever more
-- rarely, never in a loop, and never given up. For each row listed it counts the resend and
-- stamps its time, and a workspace another call holds (or its running delete, which holds the row
-- for no key update) is skipped: two sweeps at once send one job. Answers each workspace's id
-- and its resends so far, this one counted. Ids and counts only. pgboss.job is
-- onebrain_owner's (installQueues); plpgsql, which resolves it only when it runs, because the
-- sql/ files run before the queues exist on a new database.
create or replace function requeue_workspace_deletes()
returns table (workspace_id uuid, resends integer)
  language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  return query
  with lost as (
    select l.id
      from workspaces l
     where l.delete_requested_at is not null
       and coalesce(l.delete_resent_at, l.delete_requested_at)
           <= now() - interval '15 minutes' * power(2, least(l.delete_resends, 6))
       and not exists (
         select 1 from pgboss.job j
          where j.name = 'workspace-delete' and j.state in ('created', 'retry', 'active')
            and j.data ->> 'workspaceId' = l.id::text)
       for no key update of l skip locked
  ), resent as (
    update workspaces w
       set delete_resends = w.delete_resends + 1, delete_resent_at = now()
      from lost
     where w.id = lost.id
    returning w.id, w.delete_resends, w.delete_requested_at
  )
  select resent.id, resent.delete_resends from resent
   order by resent.delete_requested_at, resent.id;
end $$;

revoke execute on function requeue_workspace_deletes() from public;
grant execute on function requeue_workspace_deletes() to onebrain_worker;
