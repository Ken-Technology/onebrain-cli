-- Built-in sign-in (DEV-32631): the one-time links of the table invites, and the keys the machines
-- get through them. Safe to run again.
--
-- A link is used before any principal or workspace is known, so no role reads or writes the table
-- (370-memory-only-tables.sql). Each function does one named thing as onebrain_owner. The API makes
-- the secret and hashes it (SHA-256, hex) before it calls: no secret reaches the database.
--
-- The lifetimes are here and nowhere else, so the API role cannot ask for more:
--   7 days      a connect link: a machine gets a key that acts for the link's person
--   15 minutes  a page link: an admin's browser gets a session on the admin page
--   15 minutes  a decide link: a session for the page To decide alone, for the person of the machine
--               that asked (`onebrain page`)
-- A link is open while it is not used, not revoked and not over, and while its person is a live
-- member of its workspace, for a page link an admin; a decide link also only while the key of its
-- machine may open that page (person_machine, 310-web-sessions.sql). Removing or leaving revokes the
-- open ones (101-members.sql), so adding the person again brings none back.

-- Adds a link. No row when the person is no member, or no admin for a page link. It checks no
-- caller, so no role may run it: create_invite does for the API, and the server's own command
-- (packages/domain/src/invite-link.ts) runs as onebrain_owner.
create or replace function add_invite(p_workspace uuid, p_principal uuid, p_kind text,
                                      p_secret_hash text, p_created_by uuid)
  returns table (id uuid, expires_at timestamptz)
  language sql security definer set search_path = public, pg_temp as $$
  insert into invites (workspace_id, principal_id, kind, secret_hash, created_by, expires_at)
  select m.workspace_id, m.principal_id, p_kind, p_secret_hash, p_created_by,
         now() + case p_kind when 'connect' then interval '7 days' else interval '15 minutes' end
    from workspace_members m
    join principals p on p.id = m.principal_id
   where m.workspace_id = p_workspace and m.principal_id = p_principal
     and p.kind = 'user' and p.deleted_at is null
     and (p_kind = 'connect' or m.role = 'admin')
  returning invites.id, invites.expires_at
$$;

-- A connect link: an admin for any member, a person for themselves. A page link: for the caller
-- alone. An agent is no member and no admin person, so it makes none, whoever owns it. Which
-- channel the person came through is not known here: the domain asks for the signed-in page. But a
-- board is known (app_board, 01-settings.sql) and makes none: a link gives a key or a session of
-- the whole person, and a board is an editor at most.
create or replace function create_invite(p_principal uuid, p_kind text, p_secret_hash text)
  returns table (id uuid, expires_at timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_board() then
    raise exception 'a board makes no link' using errcode = 'OB403';
  end if;
  if p_principal is distinct from app_principal_id()
     and (p_kind <> 'connect' or not access_rules_admin()) then
    raise exception 'only a workspace admin makes a link for someone else' using errcode = 'OB403';
  end if;
  return query select a.id, a.expires_at
    from add_invite(app_workspace_id(), p_principal, p_kind, p_secret_hash, app_principal_id()) a;
  if not found then
    raise exception 'no such member' using errcode = 'P0002';
  end if;
end $$;

-- A decide link, for the person of the machine whose key calls, and for nobody else: p_key_id is that
-- key, the caller's own. No row when the key may not open the page (person_machine).
create or replace function create_decide_link(p_key_id text, p_secret_hash text)
  returns table (id uuid, principal_id uuid, expires_at timestamptz)
  language sql security definer set search_path = public, pg_temp as $$
  insert into invites (workspace_id, principal_id, kind, secret_hash, created_by, expires_at,
                       agent_key)
  select m.workspace_id, m.principal_id, 'decide', p_secret_hash, m.machine_id,
         now() + interval '15 minutes', k.id
    from agent_keys k
   cross join lateral person_machine(k.id) m
   where k.key_id = p_key_id and m.machine_id = app_principal_id()
     and m.workspace_id = app_workspace_id()
  returning invites.id, invites.principal_id, invites.expires_at
$$;

-- The open connect links of the workspace and who made each, for an admin; nothing for anyone else.
-- made_by is null for a link of the server's own command.
create or replace function list_invites_v2()
  returns table (id uuid, principal_id uuid, name text, created_at timestamptz,
                 expires_at timestamptz, made_by text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select i.id, i.principal_id, p.display_name, i.created_at, i.expires_at,
         case when i.created_by is not null then coalesce(b.display_name, 'unknown') end
    from invites i
    join principals p on p.id = i.principal_id
    left join principals b on b.id = i.created_by
   where i.workspace_id = app_workspace_id() and access_rules_admin() and i.kind = 'connect'
     and i.used_at is null and i.revoked_at is null and i.expires_at > now()
   order by i.created_at desc, i.id
$$;

-- The same without made_by, for the release before: its API calls this while a deploy migrates, and
-- after a rollback its migrate step runs its own file, whose create or replace fails over a function
-- that answers other columns. So this shape stays until no image that has it is deployed any more.
-- The drop is for a database that ran this file while this function had made_by.
drop function if exists list_invites();
create or replace function list_invites()
  returns table (id uuid, principal_id uuid, name text, created_at timestamptz,
                 expires_at timestamptz)
  language sql stable security definer set search_path = public, pg_temp as $$
  select i.id, i.principal_id, p.display_name, i.created_at, i.expires_at
    from invites i
    join principals p on p.id = i.principal_id
   where i.workspace_id = app_workspace_id() and access_rules_admin() and i.kind = 'connect'
     and i.used_at is null and i.revoked_at is null and i.expires_at > now()
   order by i.created_at desc, i.id
$$;

-- False when the workspace has no open link of this id.
create or replace function revoke_invite(p_id uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not access_rules_admin() then
    raise exception 'only a workspace admin revokes a link' using errcode = 'OB403';
  end if;
  update invites set revoked_at = now()
   where id = p_id and workspace_id = app_workspace_id()
     and used_at is null and revoked_at is null and expires_at > now();
  return found;
end $$;

-- Who an open link is for, without using it: use_invite needs their transaction. One lookup by the
-- hash and no row for every link that does not work, so an answer never says why.
create or replace function open_invite(p_secret_hash text, p_kind text)
  returns table (principal_id uuid, workspace_slug text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select i.principal_id, w.slug
    from invites i
    join principals p on p.id = i.principal_id and p.kind = 'user' and p.deleted_at is null
    join workspaces w on w.id = i.workspace_id and w.delete_requested_at is null
    join workspace_members m on m.workspace_id = i.workspace_id and m.principal_id = i.principal_id
   where i.secret_hash = p_secret_hash and i.kind = p_kind
     and i.used_at is null and i.revoked_at is null and i.expires_at > now()
     and case p_kind when 'connect' then true
                     when 'decide' then exists (select 1 from person_machine(i.agent_key))
                     else m.role = 'admin' end
$$;

-- Uses the caller's own open link up, in the transaction that gives what it is for: a failure there
-- gives the link back. One update, so two uses at once have one winner. The membership is locked
-- first, as removeMember and leave_workspace lock it: a removal waits and then takes what this
-- transaction gave, or this one finds no member. A person no issuer signed in yet gets a subject
-- of their own, local:<uuid>, which web sessions ask for and claim_principal (10-sign-in.sql) may
-- replace.
create or replace function use_invite(p_secret_hash text, p_kind text)
  returns table (id uuid, subject text)
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  perform 1 from workspace_members m
    where m.workspace_id = app_workspace_id() and m.principal_id = app_principal_id()
      and (p_kind in ('connect', 'decide') or m.role = 'admin')
      and not app_board()  -- a board uses none, as it makes none (create_invite)
      for share;
  if not found then
    return;
  end if;
  update invites i set used_at = now()
   where i.secret_hash = p_secret_hash and i.kind = p_kind
     and i.workspace_id = app_workspace_id() and i.principal_id = app_principal_id()
     and i.used_at is null and i.revoked_at is null and i.expires_at > now()
  returning i.id into v_id;
  if not found then
    return;
  end if;
  update principals p set subject = 'local:' || gen_random_uuid()
   where p.id = app_principal_id() and p.subject is null;
  return query select v_id, p.subject from principals p where p.id = app_principal_id();
end $$;

-- The agent of one machine, owned by the calling person: p_name, or p_name-2 and on when a live
-- agent has the name. create_agent (22-agent-owners.sql) checks the caller and raises 23505 for a
-- name that is taken, a race for it included.
create or replace function create_device_agent(p_name text) returns table (id uuid, name text)
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  for n in 1..1000 loop
    name := p_name || case when n = 1 then '' else '-' || n end;
    begin
      id := create_agent(name, app_principal_id());
      return next;
      return;
    exception when unique_violation then
      null; -- the next number
    end;
  end loop;
  raise exception 'no free name for this machine' using errcode = '23505';
end $$;

-- Ends the key that calls it: its id, or null when the calling agent has no such live key. The
-- policy on agent_keys lets no agent change a key (22-agent-owners.sql), and this changes its own
-- one only. The writes it queued are the loop's to drop (proposer_may_write, 292).
create or replace function revoke_own_key(p_key_id text) returns uuid
  language sql security definer set search_path = public, pg_temp as $$
  update agent_keys set revoked_at = now()
   where key_id = p_key_id and workspace_id = app_workspace_id()
     and agent_principal_id = app_principal_id() and revoked_at is null
  returning id
$$;

revoke execute on function add_invite(uuid, uuid, text, text, uuid),
  create_invite(uuid, text, text), create_decide_link(text, text), list_invites(),
  list_invites_v2(), revoke_invite(uuid), open_invite(text, text), use_invite(text, text), create_device_agent(text),
  revoke_own_key(text) from public;
grant execute on function create_invite(uuid, text, text), create_decide_link(text, text),
  list_invites(), list_invites_v2(), revoke_invite(uuid), open_invite(text, text),
  use_invite(text, text),
  create_device_agent(text), revoke_own_key(text) to onebrain_app;
