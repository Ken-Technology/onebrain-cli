-- DEV-32584: the board of a self-hosted server signs a person in with a device code (RFC 8628). The
-- tables board_codes, board_sign_ins and board_tokens. Safe to run again.
--
-- A code and a token are looked up before anyone is known, so no role reads or writes the tables.
-- Each function does one named thing as onebrain_owner. The API makes each secret and hashes it
-- (SHA-256, hex) before it calls: none reaches the database.
--
-- The lifetimes and the bounds are here and nowhere else, so the API role cannot ask for more:
--   10 minutes  a code, for one sign-in
--   1 hour      an access token
--   60 days     a refresh token, for one use, and with it the sign-in after its last refresh
--   1,000       codes nobody decided on: anyone can ask for one, so past it the oldest of the
--               biggest pile go (add_board_code): one person's opened codes, or the unopened ones
--   100         rows of each table a sweep takes, so no request pays for a backlog
-- Ending a sign-in deletes its row, and its tokens go with it. A used refresh token stays until its
-- time is over: when it comes again, somebody else may hold it, and the sign-in ends.
--
-- A sign-in belongs to a person and to no team. It needs a membership (board_person), and ends with
-- any membership of theirs: when an admin removes them, when they leave, when their team is deleted
-- (the trigger at the end of this file). So a person who is added to a team later signs in anew.
-- What its token may do in a team is an editor's at most (app_board, 01-settings.sql).
--
-- One order of locks for everyone, so no two wait for each other in a circle: a person's
-- memberships, then their codes, then their sign-ins, then a sign-in's tokens. A removal holds the
-- membership before its trigger comes here. A yes, the board's request for its tokens and a refresh
-- lock the memberships first (board_person) and keep them until they commit: a removal under way
-- is over before they look, and one that comes after waits and takes what they made. So no
-- sign-in is made for a person who has no membership when it commits.
--
-- Who takes what, each in the order it takes it. M: memberships, C: codes, S: sign-ins, T: tokens.
-- Whoever changes a statement that writes or locks two of them keeps this list, and the one in
-- docs/architecture.md, true.
--   board_person, for the four below        M of the person, key share, by the id of the team
--   board_code_waits, decide_board_code     M, then the one C
--   trade_board_code                        M, the one C, then a new S and its T
--   renew_board_tokens                      M, the one S, its T; the sweep; then rows it holds
--   put_board_tokens, for those two         the S it is given, which its caller holds, then new T
--   end_board_sign_in                       the one S, then its T (the foreign key deletes them)
--   end_my_board_sign_ins                   every S of the person, then their T
--   the trigger, when a membership ends     the M that went, then C, S and T of its person
--     removeMember, leave_workspace         their one M, the M of the team's admins when they are
--                                           one, the lock of the access rules, then the trigger
--     a workspace that is deleted           its own row, every M of it by the id of the person,
--                                           then C, S and T person by person, before the trigger
--                                           (end_board_sign_ins_of_team)
--   forget_member_access (101-members.sql)  none of C, S, T: the trigger has them
--   a person's row that is deleted          the person's own row, then M with the trigger, then C,
--                                           S and T (the foreign keys, in the order they were
--                                           made); no code deletes one
--   sweep_board_sign_ins                    C, then S with their T, then T: only rows nobody holds
--   add_board_code                          the sweep, C nobody holds, a new C: waits for no row
-- Three of them leave the order, and none of these can close a circle. The sweep holds rows of
-- many people and tokens whose sign-in it does not hold, but it takes only rows nobody holds, and
-- what runs after it waits for no row (see there). A workspace that is deleted holds one member's
-- S and T while it waits for the next member's C: it goes through its members by their ids, so
-- two that are deleted at once meet at the first person they share, and whoever else holds a C or
-- an S of a person waits for nothing of another person. And the admins' rows a removal or a leave
-- locks are other people's M: a request of this file holds none of its own rows by then, since
-- board_person waits for a team's row before it has locked a row of any later team.
--
-- What the list does not cover. In each of these Postgres ends one request as a deadlock (40P01),
-- which the API answers as 503 busy: nothing of that request is done, and it works when it is
-- sent again.
--   Older than the board, and with no row of it (DEV-37661):
--     an admin who is removed while another admin of the same team leaves or is removed: each
--       locks their own row first and then the rows of all the team's admins;
--     a member, an admin or not, who is removed while that same team is deleted: the removal has
--       the member's row and then writes rows that name the team, the deletion has the team and
--       then takes the rows of its members.
--   A request of this file can be the one that is ended in the first of the two: a yes, the page,
--     a fetch or a refresh of the admin who is removed waits for that admin's row, and the other
--     admin's leave stands in line for the same row behind it. No yes is kept then, no code is
--     used up and no token replaced (apps/api/test/board-sign-in.test.ts). The lock stays as it
--     is: for key share is the weakest a row has, one row is enough for that circle, so no order
--     helps, and a request that did not wait would refuse, or count a member as none, whenever an
--     admin of their team is removed. One order in the removal and the leave takes this file out
--     of the circle too.
--   A person's row that is deleted while that person says yes, opens a code or has a board fetch
--     its tokens: those take M and then the person's own row, for key share, through the foreign
--     key of the C or S they write, and the delete takes the two the other way round. No code
--     deletes a person.

select onebrain_deploy.row_security('board_sign_ins');
select onebrain_deploy.row_security('board_tokens');
select onebrain_deploy.row_security('board_codes');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on board_sign_ins, board_tokens, board_codes
  from onebrain_app, onebrain_worker, onebrain_loop;

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). It holds no privilege
-- here, and these admit no row.
select onebrain_deploy.policy('board_sign_ins', 'board_sign_ins_app', $ddl$
create policy board_sign_ins_app on board_sign_ins for select to onebrain_app
  using (false)
$ddl$);
select onebrain_deploy.policy('board_tokens', 'board_tokens_app', $ddl$
create policy board_tokens_app on board_tokens for select to onebrain_app
  using (false)
$ddl$);
select onebrain_deploy.policy('board_codes', 'board_codes_app', $ddl$
create policy board_codes_app on board_codes for select to onebrain_app
  using (false)
$ddl$);

-- What is over goes, a little with each new code and each refresh. Rows another request holds are
-- left for the next. A sign-in before its tokens, the order of the locks. It may hold a token whose
-- sign-in somebody else holds, so call it when the request waits for no row any more: after its
-- own locks, as renew_board_tokens does, or before statements that skip what is held.
create or replace function sweep_board_sign_ins() returns void
  language sql security definer set search_path = public, pg_temp as $$
  delete from board_codes where id in (
    select id from board_codes where expires_at <= now() limit 100 for update skip locked);
  delete from board_sign_ins where id in (
    select id from board_sign_ins where expires_at <= now() limit 100 for update skip locked);
  delete from board_tokens where id in (
    select id from board_tokens where expires_at <= now() limit 100 for update skip locked);
$$;

-- Who a board may sign in as: a live person who is a member of some team. With no team a token would
-- open GET /v1/me alone, and then work in a team they are added to later, with no new yes.
-- It locks each membership for key share, the lock a foreign key takes, until the caller commits:
-- only a removal waits for it, and it waits for a removal that has not committed yet, then no
-- longer counts that membership. A change of role does not wait. Call it before any row of this
-- file's tables is locked. The rows are locked in the order of their teams' ids. In the order of
-- the rows, two people who are admins of the same two teams could wait in a circle of four: each
-- removed from one team, which locks their row and then the other admin's, while each says yes,
-- with one row locked and waiting for the other.
create or replace function board_person(p_principal uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from workspace_members m where m.principal_id = p_principal
    order by m.workspace_id for key share;
  return found and exists (select 1 from principals p
                            where p.id = p_principal and p.kind = 'user' and p.deleted_at is null);
end $$;

-- False when one of the two is taken: the API then makes another pair. Past the bound codes go by
-- pile: the waiting codes one person has opened (board_code_waits) are a pile, and those nobody
-- opened are one more. The code with the most newer ones in its own pile goes first; of two with
-- as many, the unopened one, then the older. So it is the biggest pile that shrinks, from its
-- oldest end: a person who opens a thousand loses their own, and addresses that ask for a thousand
-- lose theirs. Neither takes the one code another person has opened, or a code somebody just asked
-- for, and no opened code goes while an unopened one with as many newer ones is there to take.
-- No bound on what one person opens. A row another request holds is left, and none goes in its
-- place. Nor does a code that changed since this statement began to read: one a person said yes
-- or no to, or opened, in that moment is not the code that was picked. So each row is looked at
-- again once it is locked (decided_at and principal_id, on c): the page said yes, and the board
-- gets its tokens.
create or replace function add_board_code(p_device_hash text, p_user_hash text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform sweep_board_sign_ins();
  delete from board_codes where id in (
    select c.id
      from (select w.id, w.principal_id
              from (select id, principal_id, created_at,
                           row_number() over (partition by principal_id
                                              order by created_at desc, id desc) as place
                      from board_codes where decided_at is null) w
             order by w.place desc, w.principal_id is not null, w.created_at, w.id
             limit least(100, greatest(0,
               (select count(*) from board_codes where decided_at is null) - 999))) w
      join board_codes c on c.id = w.id
     where c.decided_at is null and c.principal_id is not distinct from w.principal_id
       for update of c skip locked);
  insert into board_codes (device_hash, user_hash, expires_at)
  values (p_device_hash, p_user_hash, now() + interval '10 minutes')
  on conflict do nothing;
  return found;
end $$;

-- Whether a code waits for the calling person's yes or no: the page asks before it shows the code.
-- From then on it is a code a person has opened: principal_id says who, with no decision yet.
-- False for a board (app_board, 01-settings.sql): it opens no code for its person. No route
-- leads here with one.
create or replace function board_code_waits(p_user_hash text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_board() or not board_person(app_principal_id()) then
    return false;
  end if;
  update board_codes set principal_id = app_principal_id()
   where user_hash = p_user_hash and decided_at is null and expires_at > now();
  return found;
end $$;

-- The calling person's yes or no, once. False for a code that waits no more, for whoever a board
-- may not sign in as, and for a board, which decides nothing for its person: the same answer, so
-- it tells nothing. The memberships are locked before the code (board_person).
create or replace function decide_board_code(p_user_hash text, p_allow boolean) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if app_board() or not board_person(app_principal_id()) then
    return false;
  end if;
  update board_codes
     set decided_at = now(), principal_id = case when p_allow then app_principal_id() end
   where user_hash = p_user_hash and decided_at is null and expires_at > now();
  return found;
end $$;

-- The next two tokens of a sign-in, which lives on from here.
create or replace function put_board_tokens(p_sign_in uuid, p_access_hash text, p_refresh_hash text)
  returns void
  language sql security definer set search_path = public, pg_temp as $$
  update board_sign_ins set expires_at = now() + interval '60 days' where id = p_sign_in;
  insert into board_tokens (sign_in, kind, token_hash, expires_at)
  values (p_sign_in, 'access', p_access_hash, now() + interval '1 hour'),
         (p_sign_in, 'refresh', p_refresh_hash, now() + interval '60 days');
$$;

-- What the board hears when it asks for the tokens of its code: 'ok', or the error of RFC 8628 3.5.
-- A decided code is used up whatever the answer, so a code gives one sign-in at most. A yes of a
-- person who is in no team any more is a code that does not work.
-- Who said yes is read first, with no lock, so that their memberships are locked before the code.
-- A decision that comes between the two reads waits for the board's next request.
create or replace function trade_board_code(p_device_hash text, p_access_hash text,
                                            p_refresh_hash text) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_person uuid;
  v_member boolean := false;
  v_code board_codes%rowtype;
  v_sign_in uuid;
begin
  select c.principal_id into v_person from board_codes c
   where c.device_hash = p_device_hash and c.expires_at > now() and c.decided_at is not null;
  if v_person is not null then
    v_member := board_person(v_person);
  end if;
  select * into v_code from board_codes
   where device_hash = p_device_hash and expires_at > now() for update;
  if not found then
    return 'expired_token';
  end if;
  if v_code.decided_at is null or v_code.principal_id is distinct from v_person then
    return 'authorization_pending';
  end if;
  delete from board_codes where id = v_code.id;
  if v_code.principal_id is null then
    return 'access_denied';
  end if;
  if not v_member then
    return 'expired_token';
  end if;
  insert into board_sign_ins (principal_id, expires_at)
  values (v_code.principal_id, now() + interval '60 days') returning id into v_sign_in;
  perform put_board_tokens(v_sign_in, p_access_hash, p_refresh_hash);
  return 'ok';
end $$;

-- Uses a refresh token up for the next two. False for one that does not work. One that was used
-- before ends its sign-in: of two uses at once the second waits for the sign-in, then does so.
-- Whose sign-in it is is read first, with no lock: then their memberships, the sign-in and the
-- token are locked in that order, as a removal takes them. The sweep comes when this request
-- waits for nothing more: what follows it writes only rows the request holds, and new ones.
create or replace function renew_board_tokens(p_refresh_hash text, p_access_hash text,
                                              p_next_hash text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_sign_in uuid;
  v_person uuid;
  v_member boolean := false;
  v_token board_tokens%rowtype;
  v_renews boolean := false;
begin
  select s.id, s.principal_id into v_sign_in, v_person
    from board_tokens t join board_sign_ins s on s.id = t.sign_in
   where t.token_hash = p_refresh_hash and t.kind = 'refresh' and t.expires_at > now();
  if v_person is not null then
    v_member := board_person(v_person);
  end if;
  perform 1 from board_sign_ins where id = v_sign_in for update;
  if found then
    select * into v_token from board_tokens
     where token_hash = p_refresh_hash and kind = 'refresh' and expires_at > now() for update;
    v_renews := v_token.id is not null and v_token.used_at is null and v_member;
    if v_token.id is not null and not v_renews then
      delete from board_sign_ins where id = v_sign_in;
    end if;
  end if;
  perform sweep_board_sign_ins();
  if not v_renews then
    return false;
  end if;
  update board_tokens set used_at = now() where id = v_token.id;
  perform put_board_tokens(v_sign_in, p_access_hash, p_next_hash);
  return true;
end $$;

create or replace function person_of_board_token(p_access_hash text) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select p.id
    from board_tokens t
    join board_sign_ins s on s.id = t.sign_in
    join principals p on p.id = s.principal_id and p.kind = 'user' and p.deleted_at is null
   where t.token_hash = p_access_hash and t.kind = 'access' and t.expires_at > now()
$$;

-- Whoever holds a token of a sign-in may end it.
create or replace function end_board_sign_in(p_token_hash text) returns void
  language sql security definer set search_path = public, pg_temp as $$
  delete from board_sign_ins s using board_tokens t
   where t.token_hash = p_token_hash and s.id = t.sign_in;
$$;

-- Every sign-in of the calling person. How many there were.
create or replace function end_my_board_sign_ins() returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ended integer;
begin
  delete from board_sign_ins where principal_id = app_principal_id();
  get diagnostics v_ended = row_count;
  return v_ended;
end $$;

-- Whoever is a member no more has no sign-in from a board, no yes that a board has not fetched yet
-- and no code they opened: an old token opens nothing when the person is added again, which needs a
-- new yes. One place for every way a membership ends: removeMember (forget_member_access,
-- 101-members.sql, says it too), leave_workspace, and a team that is deleted, whose members go with
-- it. A definer: the role that removes holds nothing on these tables. Whoever says yes, fetches
-- tokens or refreshes for this person holds the membership (board_person), so the removal waited
-- for them before it came here, and these statements see the yes and the sign-in they made.
-- Codes before sign-ins, as end_board_sign_ins_of_team below takes them. forget_member_access took
-- them too, the other way round and before the lock of the access rules, and waited in a circle
-- with a leave: it leaves them to this trigger now.
create or replace function end_board_sign_ins_of_member() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from board_codes where principal_id = old.principal_id;
  delete from board_sign_ins where principal_id = old.principal_id;
  return null;
end $$;
select onebrain_deploy.trigger('workspace_members', 'workspace_members_board_sign_ins', $ddl$
create trigger workspace_members_board_sign_ins after delete on workspace_members
  for each row execute function end_board_sign_ins_of_member()
$ddl$);

-- A workspace that is deleted ends many memberships in one statement, and the trigger takes each
-- member's codes and sign-ins as it comes to their row: two workspaces deleted at once, with two
-- signed-in members in common, could come to those two in two orders and wait for each other. So
-- delete_workspace_rows (41-lifecycle.sql) calls this before the workspace goes: every membership
-- of it, locked in the order of the people's ids, and then, in that order too, what the trigger
-- would take of each person who has any. The trigger then finds nothing left to wait for. The
-- workspace's own row comes first, as the delete takes it before its memberships: a request that
-- named the workspace in a row it wrote and then waits for a membership still finds the two taken
-- in that order. On a server without a board the two tables are empty, and this locks the rows
-- the delete locks next.
create or replace function end_board_sign_ins_of_team(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_person uuid;
begin
  perform 1 from workspaces w where w.id = p_workspace for update;
  perform 1 from workspace_members m where m.workspace_id = p_workspace
    order by m.principal_id for update;
  for v_person in
    select m.principal_id from workspace_members m
     where m.workspace_id = p_workspace
       and (exists (select 1 from board_codes c where c.principal_id = m.principal_id)
            or exists (select 1 from board_sign_ins s where s.principal_id = m.principal_id))
     order by m.principal_id
  loop
    delete from board_codes where principal_id = v_person;
    delete from board_sign_ins where principal_id = v_person;
  end loop;
end $$;

revoke execute on function end_board_sign_ins_of_member(), end_board_sign_ins_of_team(uuid)
  from public;
revoke execute on function sweep_board_sign_ins(), board_person(uuid), add_board_code(text, text),
  board_code_waits(text), decide_board_code(text, boolean), put_board_tokens(uuid, text, text),
  trade_board_code(text, text, text), renew_board_tokens(text, text, text),
  person_of_board_token(text), end_board_sign_in(text), end_my_board_sign_ins() from public;
grant execute on function add_board_code(text, text), board_code_waits(text),
  decide_board_code(text, boolean), trade_board_code(text, text, text),
  renew_board_tokens(text, text, text), person_of_board_token(text), end_board_sign_in(text),
  end_my_board_sign_ins() to onebrain_app;
