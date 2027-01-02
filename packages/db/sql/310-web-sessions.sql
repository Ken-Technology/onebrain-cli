-- The web app's server sessions (DEV-15110): the two tables of drizzle/0018_web_sessions.sql. A
-- reload of the web app asks the API for a session it keeps for the browser's cookie, instead of
-- signing in at the issuer again. Safe to run again.
--
-- A session is looked up before any principal or workspace is known, so nothing here can go
-- through the policies. Each function does one named thing as onebrain_owner, only onebrain_app
-- may call them, and no role reads or writes the tables itself. The API hashes the cookie's value
-- and the bearer (SHA-256, hex) before it calls: no secret reaches the database.
--
-- The lifetimes and the bounds are here and nowhere else, so the API role cannot ask for more:
--   3 days      a session is over this long after its last exchange (idle)
--   30 days     a session is over this long after it began, whatever its use (absolute)
--   10 minutes  a bearer an exchange hands out, never past its session's 30 days
--   20          live sessions a person holds of each kind, whole ones and those for To decide: a
--               start beyond that ends their oldest of its own kind. Any program on a person's
--               computer can start the second kind, and must not sign them out of the first
--   5           live bearers a session holds: an exchange beyond that deletes its oldest
--   1 token     an issuer's token starts one session (its SHA-256 is kept on the row it started)
--   100         rows a start sweeps away: sessions past their 30 days, idle over 3 days, or
--               revoked over a day ago, never more per start, so no sign-in pays for a backlog
-- A session counts only while its person does: a person (never an agent) who is not deleted and
-- who still has the issuer subject that started the session, as their first or a further one. That is
-- what resolve_subject (10-sign-in.sql) answers for every token, so it is asked here too.
--
-- A session that a decide link started (`onebrain page`, 380-invites.sql) opens the page To decide
-- and nothing else. Its agent_key says which machine it came through, and its subject is written as
-- decide:<subject>, which is nobody's: so every function here that takes a session refuses it, those
-- of an older release that a rollback puts back too, and decide_session below alone takes it.

select onebrain_deploy.row_security('web_sessions');
select onebrain_deploy.row_security('web_session_credentials');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on web_sessions, web_session_credentials from onebrain_app, onebrain_worker;

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). The API role holds no
-- privilege here, and these admit no row: a session is reached through the functions below only.
select onebrain_deploy.policy('web_sessions', 'web_sessions_app', $ddl$
create policy web_sessions_app on web_sessions for select to onebrain_app
  using (false)
$ddl$);
select onebrain_deploy.policy('web_session_credentials', 'web_session_credentials_app', $ddl$
create policy web_session_credentials_app on web_session_credentials for select to onebrain_app
  using (false)
$ddl$);

-- Starts a session for a person the API has just signed in from the issuer's token. The session
-- whose cookie that request still carried (p_replaces) ends first: the person signed in again, or
-- another person did on the same browser. p_start_hash is the SHA-256 of what the issuer signed
-- in that token (its header and payload, not the signature, which can be written several ways): a
-- token that already started a session starts none (the API takes a token for 5 minutes, and a
-- row lives at least a day). Answers when the session ends for good, or null when that token was
-- used already or there is no such live person under that subject. A person holds at most 20
-- live sessions of the kind that starts: the oldest beyond that end here, as at a sign-out. Up to
-- 100 sessions that are over, whoever's, go here too (the bounds at the top).
create or replace function web_session_start(p_principal uuid, p_subject text, p_token_hash text,
                                             p_replaces text, p_start_hash text)
  returns timestamptz
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_expires timestamptz;
  v_key uuid;
begin
  if p_replaces is not null then
    perform web_session_revoke(p_replaces);
  end if;
  delete from web_sessions where id in (
    select id from web_sessions
     where expires_at <= now() or last_used_at <= now() - interval '3 days'
        or revoked_at <= now() - interval '1 day'
     limit 100);
  -- The link says what the session is for, never the caller: p_start_hash is then the link's hash.
  insert into web_sessions (principal_id, subject, token_hash, start_hash, expires_at, agent_key)
  select p.id, case when i.id is null then p_subject else 'decide:' || p_subject end,
         p_token_hash, p_start_hash, now() + interval '30 days', i.agent_key
    from principals p
    left join invites i on i.secret_hash = p_start_hash and i.kind = 'decide'
   where p.id = p_principal and p.id = resolve_subject(p_subject)
  on conflict (start_hash) do nothing
  returning expires_at, agent_key into v_expires, v_key;
  if v_expires is null then
    return null;
  end if;
  with over as (
    update web_sessions set revoked_at = now()
     where id in (
       select id from web_sessions
        where principal_id = p_principal and revoked_at is null and expires_at > now()
          and last_used_at > now() - interval '3 days'
          and (agent_key is null) = (v_key is null)
        order by created_at desc, id desc
       offset 20)
    returning id)
  delete from web_session_credentials where session_id in (select id from over);
  return v_expires;
end $$;

-- The exchange: a live session of a live person takes a new bearer (its hash) and counts as used
-- now. No row for a session that is unknown, revoked, idle over 3 days, past its 30 days, or
-- whose person is gone. Answers the person and how long the bearer is good for, in seconds. The
-- session's own bearers that ran out go here, and so do its live ones beyond the newest 4: with
-- the new one, a session holds at most 5 (one per open tab; a tab whose bearer went renews it).
create or replace function web_session_exchange(p_token_hash text, p_secret_hash text)
  returns table (principal_id uuid, expires_in_seconds integer)
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_session uuid;
  v_principal uuid;
  v_ends timestamptz;
  v_expires timestamptz;
begin
  update web_sessions s set last_used_at = now()
   where s.token_hash = p_token_hash and s.revoked_at is null
     and s.expires_at > now() and s.last_used_at > now() - interval '3 days'
     and s.principal_id = resolve_subject(s.subject)
  returning s.id, s.principal_id, s.expires_at into v_session, v_principal, v_ends;
  if not found then
    return;
  end if;
  delete from web_session_credentials c
   where c.session_id = v_session
     and (c.expires_at <= now() or c.id not in (
       select k.id from web_session_credentials k
        where k.session_id = v_session and k.expires_at > now()
        order by k.created_at desc, k.id desc
        limit 4));
  insert into web_session_credentials (session_id, secret_hash, expires_at)
  values (v_session, p_secret_hash, least(now() + interval '10 minutes', v_ends))
  returning expires_at into v_expires;
  return query select v_principal, floor(extract(epoch from v_expires - now()))::integer;
end $$;

-- The person a bearer acts for, on every request that carries one: null once the bearer ran out,
-- or its session was revoked, ran out or lost its person. Revoking a session ends its bearers here.
create or replace function resolve_web_credential(p_secret_hash text) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select s.principal_id
    from web_session_credentials c
    join web_sessions s on s.id = c.session_id
   where c.secret_hash = p_secret_hash and c.expires_at > now()
     and s.revoked_at is null and s.expires_at > now()
     and s.last_used_at > now() - interval '3 days'
     and s.principal_id = resolve_subject(s.subject)
$$;

-- The two above as the API calls them: p_has_issuer says whether the server names an issuer. A page
-- link's session (its subject is local:<uuid>, 380-invites.sql) is for a server without one, so
-- once an issuer signs people in, it and its bearers are refused as an ended session is, and
-- nothing changes. The two above stay as they are: an API of the release before still calls them.
create or replace function web_session_exchange(p_token_hash text, p_secret_hash text,
                                                p_has_issuer boolean)
  returns table (principal_id uuid, expires_in_seconds integer)
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_has_issuer and exists (select 1 from web_sessions s
                               where s.token_hash = p_token_hash and s.subject like 'local:%') then
    return;
  end if;
  return query select e.principal_id, e.expires_in_seconds
                 from web_session_exchange(p_token_hash, p_secret_hash) e;
end $$;

create or replace function resolve_web_credential(p_secret_hash text, p_has_issuer boolean)
  returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select resolve_web_credential(p_secret_hash)
   where not (p_has_issuer and exists (
     select 1 from web_session_credentials c
       join web_sessions s on s.id = c.session_id
      where c.secret_hash = p_secret_hash and s.subject like 'local:%'))
$$;

-- The machine behind a key (agent_keys.id), while that key may open its person's page: a live key of
-- an agent that a live member of the workspace owns. No row for a key that was revoked, is over or is
-- paused; for a team agent's, whoever looks after it (390-agent-person.sql); for one of a single
-- folder or without the scopes the page needs, as the page holds every memory of its person; and for
-- an app's, which has a refresh token for as long as the key lives (381-oauth.sql).
create or replace function person_machine(p_key uuid)
  returns table (machine_id uuid, principal_id uuid, workspace_id uuid, workspace_slug text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, p.id, w.id, w.slug
    from agent_keys k
    join principals a on a.id = k.agent_principal_id and a.kind = 'agent'
                     and a.workspace_id = k.workspace_id and a.deleted_at is null
    join principals p on p.id = a.owner_principal_id and p.kind = 'user' and p.deleted_at is null
    join workspaces w on w.id = k.workspace_id and w.delete_requested_at is null
    join workspace_members m on m.workspace_id = w.id and m.principal_id = p.id
   where k.id = p_key and k.revoked_at is null and k.paused_at is null
     and (k.expires_at is null or k.expires_at > now())
     and k.path_prefix is null and k.scopes @> array['read', 'write']
     and not exists (select 1 from oauth_refresh_tokens t where t.agent_key = k.id)
$$;

-- What the button of a decide link gives the calling person, once use_invite used the link up: a
-- session for To decide. ends is null, and the browser keeps its cookie, when that is a live whole
-- session of the same person: it opens the page too, and an admin would lose the others here. A live
-- whole session of somebody else is refused (23505): a browser holds one cookie, so a new one would
-- sign that person out, and anybody can send them a link. No row when no session could start.
create or replace function decide_session_start(p_subject text, p_token_hash text, p_replaces text,
                                                p_link_hash text)
  returns table (machine_id uuid, ends timestamptz)
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_whole uuid;
begin
  select m.machine_id into machine_id
    from invites i cross join lateral person_machine(i.agent_key) m
   where i.secret_hash = p_link_hash and i.kind = 'decide' and i.principal_id = app_principal_id();
  if machine_id is null then
    return;
  end if;
  select s.principal_id into v_whole
    from web_sessions s
   where s.token_hash = p_replaces and s.principal_id = resolve_subject(s.subject)
     and s.revoked_at is null
     and s.expires_at > now() and s.last_used_at > now() - interval '3 days';
  if v_whole <> app_principal_id() then
    raise exception 'the browser has a whole session of somebody else' using errcode = '23505';
  end if;
  if v_whole is null then
    ends := web_session_start(app_principal_id(), p_subject, p_token_hash, p_replaces, p_link_hash);
    if ends is null then
      return;
    end if;
  end if;
  return next;
end $$;

-- A live session for To decide, which counts as used now: its person, the one team it opens and the
-- machine it came through. No row for any other session, and none once the machine's key may not open
-- the page any more. It gives no bearer.
create or replace function decide_session(p_token_hash text)
  returns table (principal_id uuid, workspace_slug text, machine_id uuid)
  language sql security definer set search_path = public, pg_temp as $$
  update web_sessions s set last_used_at = now()
    from agent_keys k
   cross join lateral person_machine(k.id) m
    join principals p on p.id = m.principal_id
   where s.token_hash = p_token_hash and k.id = s.agent_key and s.revoked_at is null
     and s.expires_at > now() and s.last_used_at > now() - interval '3 days'
     and s.principal_id = p.id and s.subject like 'decide:%'
     and p.id = resolve_subject(substr(s.subject, length('decide:') + 1))
  returning p.id, m.workspace_slug, m.machine_id
$$;

-- Sign-out: the session ends now, and its bearers go with it. False when no live session has
-- this cookie. The row stays, with when it was revoked, for a day; a later start sweeps it away.
create or replace function web_session_revoke(p_token_hash text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_session uuid;
begin
  update web_sessions set revoked_at = now()
   where token_hash = p_token_hash and revoked_at is null
  returning id into v_session;
  if not found then
    return false;
  end if;
  delete from web_session_credentials where session_id = v_session;
  return true;
end $$;

revoke execute on function web_session_start(uuid, text, text, text, text),
  web_session_exchange(text, text), web_session_exchange(text, text, boolean),
  resolve_web_credential(text), resolve_web_credential(text, boolean), web_session_revoke(text),
  person_machine(uuid), decide_session_start(text, text, text, text), decide_session(text)
  from public;
grant execute on function web_session_start(uuid, text, text, text, text),
  web_session_exchange(text, text), web_session_exchange(text, text, boolean),
  resolve_web_credential(text), resolve_web_credential(text, boolean), web_session_revoke(text),
  decide_session_start(text, text, text, text), decide_session(text)
  to onebrain_app;
