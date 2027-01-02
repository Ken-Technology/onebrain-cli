-- What the current transaction is scoped to. Set by withPrincipal, withUser and
-- withWorkspaceWorker in packages/db/src/client.ts.
--
-- Rules for every file in this folder:
-- - A function that crosses workspaces is security definer, owned by onebrain_owner, with
--   set search_path = public, pg_temp, so no temporary table can stand in for a real one.
-- - No function is executable by public. Each file revokes and grants its functions by name.
-- - A policy, a trigger, an index or row-level security goes through 00-deploy-helpers.sql, so a
--   re-run that changes nothing takes no lock on the table.

-- Raises when no workspace is set, so a query that forgot its scope fails instead of returning nothing.
-- SQLSTATE OB001 (ours): a missing scope is a bug in the code, not a refused permission (42501).
-- An agent key that is refused raises no OB001: its sign-in itself fails, with OB401 (refuse_sign_in,
-- 431-key-sign-in.sql), so what was sent behind it never runs without a scope. OB401 is no bug:
-- Postgres's log has one for each read of an open line whose key was revoked or expired.
create or replace function app_workspace_id() returns uuid language plpgsql stable as $$
declare
  v text := nullif(current_setting('app.workspace_id', true), '');
begin
  if v is null then
    raise exception 'app.workspace_id is not set' using errcode = 'OB001';
  end if;
  return v::uuid;
end $$;

create or replace function app_principal_id() returns uuid language sql stable as $$
  select nullif(current_setting('app.principal_id', true), '')::uuid
$$;

create or replace function app_acts_as() returns uuid language sql stable as $$
  select nullif(current_setting('app.acts_as', true), '')::uuid
$$;

-- Whether the caller is a board: a person who signed in from the board of a self-hosted server
-- (382-board-sign-in.sql, DEV-32584). withPrincipal and withUser set app.board beside the settings
-- above, for such a caller alone: on a server where no board signs anyone in it is never set, and
-- every answer below is the one it was.
--
-- A board is an editor at most, here as in the API (authenticate, sign-in.ts). So whatever reads the
-- caller's role takes it through board_role, what asks for an admin refuses a board, and a board
-- makes nothing that would act as its person without that limit: no agent, no key, no link and no
-- yes to an app. packages/db/test/board-role.test.ts names every function that reads a role.
create or replace function app_board() returns boolean language sql stable as $$
  select coalesce(current_setting('app.board', true) = 'on', false)
$$;

-- The role a caller has with p_role in the membership: an admin's board is an editor.
create or replace function board_role(p_role text) returns text language sql stable as $$
  select case when p_role = 'admin' and app_board() then 'editor' else p_role end
$$;

revoke execute on function app_workspace_id(), app_principal_id(), app_acts_as(), app_board(),
  board_role(text) from public;
grant execute on function app_workspace_id(), app_principal_id(), app_acts_as(), app_board(),
  board_role(text) to onebrain_app, onebrain_worker;
