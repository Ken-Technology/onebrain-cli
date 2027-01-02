-- The ways a member signs in, as an admin sets them (DEV-39849): their GitHub account by its number, and
-- their email. Safe to run again. packages/domain/src/identity/ways-in.ts calls these.
--
-- A person is one principal in every workspace, so what an admin says here must open nothing that is
-- not theirs to open:
--   1. may_change_ways_in: the admin runs every workspace the person is in, and has a place in each
--      organization that is no lower than the person's.
--   2. github_link_ends: a workspace adds the person, or an organization gives them a place above its
--      members, and a link ends unless the admin who made it (linked_by) runs that one too. Whoever
--      adds the person does not count: they need not know of the link. They trust the address they
--      added, and GitHub can prove it again (claim_principal).
--   3. set_member_email takes the sign-ins that the old address brought, and makes the GitHub account,
--      which GitHub proved for that address, a mere link of this workspace.
-- So nobody can prepare a person here, with an address or an account of somebody else, and wait for
-- another team to add them.
--
-- And nobody gets at what is private to a person, who alone reads it, admins included (docs/access.md).
-- Whoever adds a person says how they come in, until their first sign-in (principals.signed_in_at, which
-- stays). After that an admin can only ask (ways_in_asked): the account or the address opens nothing until
-- the person says yes, signed in themselves (answer_way_in). Without that, an admin could give a member a
-- GitHub account of their own and read as them. To take a way in needs no yes, as it lets nobody in. Who
-- has lost every way in is added as a new person. my_ways_in shows a person all that opens their account,
-- and drop_my_way_in takes what is not theirs, also what an admin had set before their first sign-in.
--
-- A person without an email has GitHub's own address for the account, <id>+<login>@users.noreply.github.com.
-- It names the account and nobody else, so a link that fits it needs no admin's word (linked_in null).

-- Whether this is GitHub's own address for the account with this number.
create or replace function github_address_of(p_email text, p_github_id bigint) returns boolean
  language sql immutable set search_path = public, pg_temp as $$
  select coalesce(p_email ~ ('^' || p_github_id || '\+[a-z0-9_-]+@users\.noreply\.github\.com$'), false)
$$;

create or replace function may_change_ways_in(p_principal uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select is_workspace_admin()
     and exists (select 1 from workspace_members
                  where workspace_id = app_workspace_id() and principal_id = p_principal)
     and not exists (
       select 1 from workspace_members t
        where t.principal_id = p_principal
          and not exists (select 1 from workspace_members a
                           where a.workspace_id = t.workspace_id and a.principal_id = app_principal_id()
                             and a.role = 'admin'))
     and not exists (
       select 1 from organization_members t
        where t.principal_id = p_principal and t.role <> 'member'
          and not exists (select 1 from organization_members a
                           where a.organization_id = t.organization_id
                             and a.principal_id = app_principal_id() and a.role in ('owner', t.role)))
$$;

-- Takes the sign-ins of a person at GitHub, or all the others. What they had open with one ends, as
-- every request asks resolve_subject (10-sign-in.sql).
create or replace function drop_subjects(p_principal uuid, p_github boolean) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_next text;
begin
  delete from principal_subjects s
   where s.principal_id = p_principal and (split_part(s.subject, '|', 1) = 'github') = p_github;
  if exists (select 1 from principals p where p.id = p_principal
              and (split_part(p.subject, '|', 1) = 'github') = p_github) then
    delete from principal_subjects s where s.subject = (
      select f.subject from principal_subjects f where f.principal_id = p_principal
       order by f.created_at, f.subject limit 1)
    returning s.subject into v_next;
    update principals p set subject = v_next where p.id = p_principal;
  end if;
end $$;

-- The member of this workspace, locked, for a change of how they sign in. `for update` and no weaker
-- lock: a team that adds the person at the same moment (github_link_ends) then waits for the link, or
-- this waits for the team, and one of the two checks sees the other. An account whose own address
-- they have (p_github_id) is theirs whoever asks: two teams may both invite it.
create or replace function lock_ways_in(p_principal uuid, p_github_id bigint) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_email text;
begin
  if not is_workspace_admin() then
    raise exception 'Only a workspace admin can do this' using errcode = 'OB403';
  end if;
  select p.email into v_email from principals p
    join workspace_members m on m.principal_id = p.id and m.workspace_id = app_workspace_id()
   where p.id = p_principal and p.kind = 'user' and p.deleted_at is null
     for update of p;
  if not found then
    raise exception 'No such member' using errcode = 'P0002';
  end if;
  if not may_change_ways_in(p_principal) and not github_address_of(v_email, p_github_id) then
    raise exception 'This person is in a team the caller does not run' using errcode = 'OB403';
  end if;
  return v_email;
end $$;

-- Whether a new way in waits for the person's own yes. An admin who changes their own has said it.
create or replace function must_ask(p_principal uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select p_principal is distinct from app_principal_id()
     and exists (select 1 from principals p where p.id = p_principal and (p.signed_in_at is not null or p.subject is not null))
$$;

-- 23505: the account is somebody else's. A link that waits for a person who is in no team any more
-- gives way.
create or replace function free_github_account(p_principal uuid, p_github_id bigint) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_subject text := 'github|' || p_github_id;
begin
  delete from github_accounts g
   where g.github_id = p_github_id and g.principal_id <> p_principal and g.linked_in is not null
     and not exists (select 1 from workspace_members m where m.principal_id = g.principal_id);
  if exists (select 1 from github_accounts g where g.github_id = p_github_id and g.principal_id <> p_principal)
     or exists (select 1 from principals p where p.subject = v_subject and p.id <> p_principal)
     or exists (select 1 from principal_subjects s where s.subject = v_subject and s.principal_id <> p_principal) then
    raise exception 'That account is somebody else''s' using errcode = '23505';
  end if;
end $$;

-- p_own: the person's own word or address names the account, so the link is no admin's and never ends.
create or replace function put_github_account(p_principal uuid, p_github_id bigint, p_login text, p_own boolean)
  returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform drop_subjects(p_principal, true);
  insert into github_accounts (principal_id, github_id, login, asked_at, linked_in, linked_by)
  values (p_principal, p_github_id, p_login, now(),
          case when not p_own then app_workspace_id() end, case when not p_own then app_principal_id() end)
  on conflict (principal_id) do update
    set github_id = excluded.github_id, login = excluded.login, asked_at = excluded.asked_at,
        linked_in = excluded.linked_in, linked_by = excluded.linked_by, used_at = null, created_at = now();
end $$;

-- An approval for the board that went by the old address goes by the new one.
create or replace function put_email(p_principal uuid, p_email text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update workspace_members m set board_github = p_email
    from principals p where p.id = p_principal and m.principal_id = p.id and m.board_github = p.email;
  update principals p set email = p_email, added_again_at = null where p.id = p_principal;
end $$;

-- Takes one way in, and what an admin asked about it. 22023: it is the one they have. Without an email
-- they have GitHub's own address for their account.
create or replace function drop_way_in(p_principal uuid, p_way text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_email text;
  v_github bigint;
  v_login text;
begin
  select p.email, g.github_id, g.login into v_email, v_github, v_login
    from principals p left join github_accounts g on g.principal_id = p.id where p.id = p_principal;
  delete from ways_in_asked a where a.principal_id = p_principal and a.way = p_way;
  if p_way = 'github' then
    if github_address_of(v_email, v_github) then
      raise exception 'They have no other way in' using errcode = '22023';
    end if;
    perform drop_subjects(p_principal, true);
    delete from github_accounts g where g.principal_id = p_principal;
    -- Their email is now the one way in, so it has to let them in, also when they were added again.
    update principals p set added_again_at = null where p.id = p_principal and p.subject is null;
  elsif v_github is null or v_login is null then
    raise exception 'They have no other way in' using errcode = '22023';
  elsif not github_address_of(v_email, v_github) then
    perform drop_subjects(p_principal, false);
    perform drop_subjects(p_principal, true);
    update github_accounts g set linked_in = null, linked_by = null where g.principal_id = p_principal;
    perform put_email(p_principal, v_github || '+' || lower(v_login) || '@users.noreply.github.com');
  end if;
end $$;

-- Says which GitHub account is a member's, in the place of the one they had. True: the person is asked,
-- and nothing has changed yet. 23505: it is somebody else's.
create or replace function link_github_account(p_principal uuid, p_github_id bigint, p_login text)
  returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_own boolean;
begin
  -- As claim_principal: one claim of a subject at a time, then the person.
  perform pg_advisory_xact_lock(hashtextextended('sign-in:github|' || p_github_id, 0));
  v_own := github_address_of(lock_ways_in(p_principal, p_github_id), p_github_id);
  perform free_github_account(p_principal, p_github_id);
  delete from ways_in_asked a where a.principal_id = p_principal and a.way = 'github';
  update github_accounts g set login = p_login, asked_at = now()
   where g.principal_id = p_principal and g.github_id = p_github_id;
  if found then
    return false;
  end if;
  -- Also an account that their address names: an admin may have written that address.
  if must_ask(p_principal) then
    insert into ways_in_asked (principal_id, way, value, login, asked_in, asked_by)
    values (p_principal, 'github', p_github_id, p_login, app_workspace_id(), app_principal_id());
    return true;
  end if;
  perform put_github_account(p_principal, p_github_id, p_login, v_own);
  return false;
end $$;

-- Takes a member's GitHub account. 22023: it is the one way in they have.
create or replace function unlink_github_account(p_principal uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lock_ways_in(p_principal, null);
  perform drop_way_in(p_principal, 'github');
end $$;

-- Gives a member another email, or with null takes it. True: the person is asked, and nothing has
-- changed yet. 22023: it is the one way in they have. 23505: somebody has that address.
create or replace function set_member_email(p_principal uuid, p_email text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_old text := lock_ways_in(p_principal, null);
  v_new text := lower(trim(p_email));
begin
  if v_new is null then
    perform drop_way_in(p_principal, 'email');
    return false;
  end if;
  delete from ways_in_asked a where a.principal_id = p_principal and a.way = 'email';
  if v_new = v_old then
    return false;
  end if;
  if exists (select 1 from principals p where p.email = v_new) then
    raise exception 'Somebody has that address' using errcode = '23505';
  end if;
  if must_ask(p_principal) then
    insert into ways_in_asked (principal_id, way, value, asked_in, asked_by)
    values (p_principal, 'email', v_new, app_workspace_id(), app_principal_id());
    return true;
  end if;
  perform drop_subjects(p_principal, false);
  perform drop_subjects(p_principal, true);
  update github_accounts g
     set linked_in = case when not github_address_of(v_new, g.github_id) then app_workspace_id() end,
         linked_by = case when not github_address_of(v_new, g.github_id) then app_principal_id() end
   where g.principal_id = p_principal;
  perform put_email(p_principal, v_new);
  return false;
end $$;

-- The caller, a person and no board, locked as lock_ways_in locks a member.
create or replace function lock_my_ways_in() returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  select p.id into v_id from principals p
   where p.id = app_principal_id() and p.kind = 'user' and p.deleted_at is null and not app_board()
     for update;
  if v_id is null then
    raise exception 'Only a person signed in themselves can do this' using errcode = 'OB403';
  end if;
  return v_id;
end $$;

-- What opens the caller's account, and what an admin asks them about (waits), with who asked and where.
create or replace function my_ways_in()
  returns table (way text, value text, login text, waits boolean, asked_by text, asked_in text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select 'email', p.email, null, false, null, null from principals p
   where p.id = app_principal_id() and p.kind = 'user' and not app_board()
  union all
  select 'github', g.github_id::text, g.login, false, null, null from github_accounts g
   where g.principal_id = app_principal_id() and not app_board()
  union all
  select a.way, a.value, a.login, true, b.display_name, w.name from ways_in_asked a
    join workspaces w on w.id = a.asked_in left join principals b on b.id = a.asked_by
   where a.principal_id = app_principal_id() and not app_board()
$$;

-- The caller's yes or no to what an admin asked. p_value is what the page showed them: P0002 when
-- something else waits by now, or nothing. 23505: somebody else has it since.
create or replace function answer_way_in(p_way text, p_value text, p_yes boolean) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_login text;
begin
  perform pg_advisory_xact_lock(hashtextextended('sign-in:' || p_way || '|' || p_value, 0));
  v_id := lock_my_ways_in();
  delete from ways_in_asked a where a.principal_id = v_id and a.way = p_way and a.value = p_value
  returning a.login into v_login;
  if not found then
    raise exception 'Nobody asks that any more' using errcode = 'P0002';
  end if;
  if not p_yes then
    return;
  end if;
  if p_way = 'github' then
    perform free_github_account(v_id, p_value::bigint);
    perform put_github_account(v_id, p_value::bigint, v_login, true);
  else
    -- The old address brought these. Their GitHub account stays: they said themselves that they are here.
    perform drop_subjects(v_id, false);
    perform put_email(v_id, p_value);
  end if;
end $$;

-- Takes a way in of the caller that is not theirs, or that they no longer want.
create or replace function drop_my_way_in(p_way text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform drop_way_in(lock_my_ways_in(), p_way);
end $$;

-- What this workspace's members are asked, for its admins.
create or replace function member_ways_asked()
  returns table (principal_id uuid, way text, value text, login text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.principal_id, a.way, a.value, a.login from ways_in_asked a
    join workspace_members m on m.principal_id = a.principal_id and m.workspace_id = app_workspace_id()
   where a.asked_in = app_workspace_id() and is_workspace_admin()
$$;

-- The person an invite by GitHub account is for: whoever it signs in, when this workspace may know them
-- by it, else null and a new person is added. 23505: it signs in somebody of another team, whose address
-- is not this admin's to read.
create or replace function person_of_github_account(p_github_id bigint) returns text
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_email text;
  v_linked_in uuid;
  v_id uuid;
begin
  if not is_workspace_admin() then
    raise exception 'Only a workspace admin can do this' using errcode = 'OB403';
  end if;
  select p.id, p.email, g.linked_in into v_id, v_email, v_linked_in
    from github_accounts g join principals p on p.id = g.principal_id where g.github_id = p_github_id;
  if v_id is null then
    return null;
  end if;
  if v_linked_in = app_workspace_id() or github_address_of(v_email, p_github_id)
     or exists (select 1 from workspace_members m
                 where m.principal_id = v_id and m.workspace_id = app_workspace_id()) then
    return v_email;
  end if;
  if v_linked_in is not null
     and not exists (select 1 from workspace_members m where m.principal_id = v_id) then
    return null; -- link_github_account takes that link away
  end if;
  raise exception 'That account is somebody else''s' using errcode = '23505';
end $$;

-- The GitHub accounts of this workspace's members, for its admins. asked: GitHub was asked for the
-- login within a day, so a page need not ask again.
create or replace function member_github_accounts()
  returns table (principal_id uuid, github_id text, login text, asked boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select g.principal_id, g.github_id::text, g.login, coalesce(g.asked_at > now() - interval '1 day', false)
    from github_accounts g
    join workspace_members m on m.principal_id = g.principal_id and m.workspace_id = app_workspace_id()
   where is_workspace_admin()
$$;

-- Whether a member has signed in with a GitHub account alone, which principals.subject does not say.
create or replace function members_in_by_github() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select g.principal_id from github_accounts g
    join workspace_members m on m.principal_id = g.principal_id and m.workspace_id = app_workspace_id()
   where g.used_at is not null and app_workspace_id() in (select my_workspace_ids())
$$;

-- The accounts of the members approved for the board, for whoever may read that list
-- (listBoardPeople, packages/domain/src/identity/board-people.ts).
create or replace function board_github_accounts() returns table (principal_id uuid, github_id text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select g.principal_id, g.github_id::text from github_accounts g
    join workspace_members m on m.principal_id = g.principal_id
   where m.workspace_id = app_workspace_id() and m.board_github is not null
$$;

-- Keeps what GitHub said the login of an account is now, null when it said none. The member when the
-- login is another than before, else null.
create or replace function name_github_account(p_github_id bigint, p_login text) returns uuid
  language sql security definer set search_path = public, pg_temp as $$
  with old as (
    select g.principal_id, g.login from github_accounts g
     where g.github_id = p_github_id and is_workspace_admin()
       and exists (select 1 from workspace_members m
                    where m.principal_id = g.principal_id and m.workspace_id = app_workspace_id())
       for update of g
  ), kept as (
    update github_accounts g set login = coalesce(p_login, g.login), asked_at = now()
      from old where g.principal_id = old.principal_id
  )
  select old.principal_id from old where p_login is distinct from old.login and p_login is not null
$$;

-- Rule 2 above, for every way into a workspace or up in an organization. Who came in with a link that
-- ends and has nothing else left comes in by the email they were added with (drop_way_in). Who makes an
-- organization or a workspace themselves keeps the link they came in with: nobody else is in it, and the
-- admin who made the link runs it no more than before.
create or replace function github_link_ends() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_runs boolean;
  v_alone boolean;
begin
  perform 1 from principals p where p.id = new.principal_id for key share; -- lock_ways_in
  if tg_table_name = 'workspace_members' then
    v_alone := not exists (select 1 from workspace_members o
                            where o.workspace_id = new.workspace_id and o.principal_id <> new.principal_id);
    select g.linked_in = new.workspace_id
           or exists (select 1 from workspace_members a
                       where a.workspace_id = new.workspace_id and a.principal_id = g.linked_by
                         and a.role = 'admin')
      into v_runs from github_accounts g where g.principal_id = new.principal_id and g.linked_in is not null;
  else
    v_alone := not exists (select 1 from organization_members o
                            where o.organization_id = new.organization_id and o.principal_id <> new.principal_id);
    select new.role = 'member'
           or exists (select 1 from organization_members a
                       where a.organization_id = new.organization_id and a.principal_id = g.linked_by
                         and a.role in ('owner', new.role))
      into v_runs from github_accounts g where g.principal_id = new.principal_id and g.linked_in is not null;
  end if;
  if not v_runs and v_alone and new.principal_id = app_principal_id()
     and exists (select 1 from github_accounts g where g.principal_id = new.principal_id and g.used_at is not null) then
    return null;
  end if;
  if not v_runs then -- null: no such link
    delete from github_accounts g where g.principal_id = new.principal_id;
    update principals p set added_again_at = null where p.id = new.principal_id and p.subject is null;
  end if;
  return null;
end $$;

select onebrain_deploy.trigger('workspace_members', 'workspace_members_github_link_ends', $ddl$
  create trigger workspace_members_github_link_ends after insert on workspace_members
    for each row execute function github_link_ends()
$ddl$);
select onebrain_deploy.trigger('organization_members', 'organization_members_github_link_ends', $ddl$
  create trigger organization_members_github_link_ends after insert or update of role on organization_members
    for each row execute function github_link_ends()
$ddl$);

revoke execute on function github_address_of(text, bigint), may_change_ways_in(uuid),
  drop_subjects(uuid, boolean), lock_ways_in(uuid, bigint), link_github_account(uuid, bigint, text),
  unlink_github_account(uuid), set_member_email(uuid, text), person_of_github_account(bigint),
  member_github_accounts(), members_in_by_github(), board_github_accounts(),
  name_github_account(bigint, text), github_link_ends(), must_ask(uuid),
  free_github_account(uuid, bigint), put_github_account(uuid, bigint, text, boolean),
  put_email(uuid, text), drop_way_in(uuid, text), lock_my_ways_in(), my_ways_in(),
  answer_way_in(text, text, boolean), drop_my_way_in(text), member_ways_asked() from public;
grant execute on function may_change_ways_in(uuid), link_github_account(uuid, bigint, text),
  unlink_github_account(uuid), set_member_email(uuid, text), person_of_github_account(bigint),
  member_github_accounts(), members_in_by_github(), board_github_accounts(),
  name_github_account(bigint, text), my_ways_in(), answer_way_in(text, text, boolean),
  drop_my_way_in(text), member_ways_asked() to onebrain_app;
