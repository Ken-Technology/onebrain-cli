-- Web wiring, task 18: what a member reads about the other members, and leaving a workspace.
-- Safe to run again.

-- Each member of the current workspace with their row in its organization. A member reads only
-- their own organization_members row (organization_members_app, 02-workspace-policies.sql), so a
-- definer function answers for the others. Nothing for a caller who is not in the workspace.
create or replace function member_org_roles() returns table (principal_id uuid, role text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select om.principal_id, om.role
    from workspaces w
    join organization_members om on om.organization_id = w.organization_id
    join workspace_members m on m.workspace_id = w.id and m.principal_id = om.principal_id
   where w.id = app_workspace_id()
     and app_workspace_id() in (select my_workspace_ids())
$$;

-- The calling person leaves the current workspace, with what removeMember takes: their group
-- memberships, their grants, their reviewer entries, their open invite links and every live key of
-- the agents they own here. Their web sessions stay: they open nothing here any more, and the person
-- left by their own hand. Their sign-ins from a board end, as for everyone whose membership goes
-- (382-board-sign-in.sql). Only an admin may delete those rows through the policies
-- (20-identity.sql), so a definer function does it for any member. outcome 'left' with the keys it revoked, 'last_admin' when the caller is the one admin,
-- 'not_member' when the caller is not in the workspace.
create or replace function leave_workspace() returns table (outcome text, revoked_keys integer)
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_me uuid := app_principal_id();
  v_role text;
  v_revoked integer;
begin
  -- No board leaves for its person (app_board, 01-settings.sql): it changes nobody's membership.
  if app_board() then
    raise exception 'A board leaves no workspace' using errcode = 'OB403';
  end if;
  select m.role into v_role from workspace_members m
   where m.workspace_id = v_ws and m.principal_id = v_me for update;
  if v_role is null then
    return query select 'not_member'::text, 0;
    return;
  end if;
  if v_role = 'admin' then
    -- Locked, so two admins leaving at once cannot leave the workspace without one. The count is
    -- a new statement, so it sees what the other one committed while this one waited.
    perform 1 from workspace_members m where m.workspace_id = v_ws and m.role = 'admin' for update;
    if (select count(*) from workspace_members m where m.workspace_id = v_ws and m.role = 'admin') <= 1 then
      return query select 'last_admin'::text, 0;
      return;
    end if;
  end if;
  delete from group_members gm where gm.workspace_id = v_ws and gm.principal_id = v_me;
  -- grants.grantee_id has no foreign key, so the workspace filter is ours.
  delete from grants g
   where g.workspace_id = v_ws and g.grantee_kind = 'principal' and g.grantee_id = v_me;
  delete from folder_reviewers r where r.workspace_id = v_ws and r.principal_id = v_me;
  update invites i set revoked_at = now()
   where i.workspace_id = v_ws and i.principal_id = v_me
     and i.used_at is null and i.revoked_at is null;
  -- The lock of the access rules, which access_rules_forget (372-access-rules.sql) takes too, before the
  -- membership goes, as in removeMember. The trigger on the membership writes the agents whose person
  -- they are (390-agent-person.sql), and who decides about a memory of such an agent holds this lock
  -- first and then the agent (375-overrule.sql): the other way round, each would wait for the other.
  perform pg_advisory_xact_lock(hashtextextended('access-rules:' || v_ws::text, 0));
  -- Their agents' keys end with them, as in removeMember: a leaked one must not outlive them.
  update agent_keys k set revoked_at = now()
   where k.workspace_id = v_ws and k.revoked_at is null
     and k.agent_principal_id in (
       select a.id from principals a
        where a.kind = 'agent' and a.workspace_id = v_ws and a.owner_principal_id = v_me);
  get diagnostics v_revoked = row_count;
  delete from workspace_members m where m.workspace_id = v_ws and m.principal_id = v_me;
  update principals p set current_workspace_id = null
   where p.id = v_me and p.current_workspace_id = v_ws;
  return query select 'left'::text, v_revoked;
end $$;

-- What removeMember (packages/domain/src/identity/members.ts) takes besides the membership: the
-- person's group memberships, grants and reviewer entries in the current workspace, on deleted
-- folders too. Row-level security hides a deleted folder's grants and reviewer entries from every
-- caller (readable_node_ids, can_manage), so deletes under it skip them and a restore of the folder
-- would give them back. Their open invite links end too, and so do their web sessions with every
-- bearer (DEV-32631): adding them again brings none back. A session belongs to no workspace, so it
-- ends only for a member of this one: no admin signs out a person of another workspace by id. A
-- workspace admin only (is_workspace_admin, 20-identity.sql). Call it before the membership goes.
-- Their sign-ins from a board, and a yes of theirs that no board has fetched yet, end with the
-- membership row itself (the trigger in 382-board-sign-in.sql) and are not touched here: one place
-- takes them for every way a membership ends, at one point in the order of the locks. Taken here,
-- before the lock of the access rules that removeMember takes next, they met a leave, which takes
-- that lock first: two people, each removed from one workspace while leaving another, waited in a
-- circle of four.
create or replace function forget_member_access(p_principal uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin removes a member' using errcode = 'OB403';
  end if;
  delete from group_members gm where gm.workspace_id = v_ws and gm.principal_id = p_principal;
  delete from grants g
   where g.workspace_id = v_ws and g.grantee_kind = 'principal' and g.grantee_id = p_principal;
  delete from folder_reviewers r where r.workspace_id = v_ws and r.principal_id = p_principal;
  update invites i set revoked_at = now()
   where i.workspace_id = v_ws and i.principal_id = p_principal
     and i.used_at is null and i.revoked_at is null;
  if exists (select 1 from workspace_members m
              where m.workspace_id = v_ws and m.principal_id = p_principal) then
    update web_sessions s set revoked_at = now()
     where s.principal_id = p_principal and s.revoked_at is null;
    delete from web_session_credentials c using web_sessions s
     where s.id = c.session_id and s.principal_id = p_principal;
  end if;
end $$;

revoke execute on function member_org_roles(), leave_workspace(), forget_member_access(uuid)
  from public;
grant execute on function member_org_roles(), leave_workspace(), forget_member_access(uuid)
  to onebrain_app;
