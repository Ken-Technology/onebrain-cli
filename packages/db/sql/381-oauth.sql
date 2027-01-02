-- DEV-32636: a server with built-in sign-in signs its own MCP clients in. The apps that ask, the
-- codes a person's yes gives them, and what renews their keys: the tables oauth_clients, oauth_codes
-- and oauth_refresh_tokens. Safe to run again.
--
-- An app trades a code or a refresh token before any principal or workspace is known, so no role
-- reads or writes the tables. Each function does one named thing as onebrain_owner. The API makes
-- each secret and hashes it (SHA-256, hex) before it calls: none reaches the database.
--
-- The lifetimes and the bounds are here and nowhere else, so the API role cannot ask for more:
--   60 seconds  a code, for one use
--   60 days     a refresh token, for one use: 30 days longer than the key it renews
--   1 day       a used or ended code stays this long, so a second use of it still ends its key
--   1 day       an app no person let in yet is known this long after it registered
--   90 days     any other app, after the last code or key it got
--   1,000       apps no person let in yet: anyone can register one, so past it the oldest go
--   100         rows of each table a sweep takes, so no request pays for a backlog
-- An app's key is an agent key (21-agent-keys.sql), and one connection is one row of agent_keys: a
-- refresh changes that key's secret and its end in place. So a pause stays, a revoked key is never
-- renewed, and an admin sees one key for each connection.

select onebrain_deploy.row_security('oauth_clients');
select onebrain_deploy.row_security('oauth_codes');
select onebrain_deploy.row_security('oauth_refresh_tokens');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on oauth_clients, oauth_codes, oauth_refresh_tokens
  from onebrain_app, onebrain_worker, onebrain_loop;

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). It holds no privilege
-- here, and these admit no row.
select onebrain_deploy.policy('oauth_clients', 'oauth_clients_app', $ddl$
create policy oauth_clients_app on oauth_clients for select to onebrain_app
  using (false)
$ddl$);
select onebrain_deploy.policy('oauth_codes', 'oauth_codes_app', $ddl$
create policy oauth_codes_app on oauth_codes for select to onebrain_app
  using (false)
$ddl$);
select onebrain_deploy.policy('oauth_refresh_tokens', 'oauth_refresh_tokens_app', $ddl$
create policy oauth_refresh_tokens_app on oauth_refresh_tokens for select to onebrain_app
  using (false)
$ddl$);

-- What is over goes, a little with each new row. Rows another request holds are left for the next.
create or replace function sweep_oauth() returns void
  language sql security definer set search_path = public, pg_temp as $$
  delete from oauth_refresh_tokens where id in (
    select t.id from oauth_refresh_tokens t join agent_keys k on k.id = t.agent_key
     where t.expires_at <= now() or k.revoked_at is not null
     limit 100 for update of t skip locked);
  delete from oauth_codes where id in (
    select id from oauth_codes where expires_at <= now() - interval '1 day'
     limit 100 for update skip locked);
  delete from oauth_clients where id in (
    select id from oauth_clients
     where coalesce(used_at + interval '90 days', seen_at + interval '1 day') <= now()
     limit 100 for update skip locked);
$$;

-- An app that registered, or whose own document was just read: what it says now replaces what it
-- said before.
create or replace function keep_oauth_client(p_client_id text, p_name text, p_redirect_uris text[])
  returns void
  language sql security definer set search_path = public, pg_temp as $$
  select sweep_oauth();
  delete from oauth_clients where id in (
    select id from oauth_clients where used_at is null
     order by seen_at desc, id offset 999 limit 100 for update skip locked);
  insert into oauth_clients (client_id, name, redirect_uris)
  values (p_client_id, p_name, p_redirect_uris)
  on conflict (client_id) do update
    set name = excluded.name, redirect_uris = excluded.redirect_uris, seen_at = now();
$$;

create or replace function oauth_client(p_client_id text)
  returns table (name text, redirect_uris text[])
  language sql stable security definer set search_path = public, pg_temp as $$
  select c.name, c.redirect_uris from oauth_clients c where c.client_id = p_client_id
$$;

-- The calling person's yes, in the current workspace. Null for a caller who is no member of it (an
-- agent never is), for a board (app_board, 01-settings.sql: the app's key would act as the whole
-- person), or for an app nobody knows any more.
create or replace function add_oauth_code(p_client_id text, p_code_hash text, p_redirect_uri text,
                                          p_challenge text, p_scopes text[]) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  perform sweep_oauth();
  insert into oauth_codes (workspace_id, principal_id, client, code_hash, redirect_uri, challenge,
                           scopes, expires_at)
  select m.workspace_id, m.principal_id, c.id, p_code_hash, p_redirect_uri, p_challenge,
         p_scopes, now() + interval '60 seconds'
    from workspace_members m
    join principals p on p.id = m.principal_id and p.kind = 'user' and p.deleted_at is null
    join oauth_clients c on c.client_id = p_client_id
   where m.workspace_id = app_workspace_id() and m.principal_id = app_principal_id()
     and not app_board()
  returning id into v_id;
  if v_id is not null then
    update oauth_clients set used_at = now() where client_id = p_client_id;
  end if;
  return v_id;
end $$;

-- What a code that still works is for, without using it: a key needs the person's transaction.
create or replace function open_oauth_code(p_code_hash text)
  returns table (client_id text, client_name text, redirect_uri text, challenge text,
                 scopes text[], principal_id uuid, workspace_slug text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select c.client_id, c.name, o.redirect_uri, o.challenge, o.scopes, o.principal_id, w.slug
    from oauth_codes o
    join oauth_clients c on c.id = o.client
    join workspaces w on w.id = o.workspace_id
   where o.code_hash = p_code_hash and o.used_at is null and o.expires_at > now()
$$;

-- One update, so two uses at once have one winner. It asks no caller: whoever holds a code may use
-- it up, and one that came with the wrong app or verifier is used up too.
create or replace function use_oauth_code(p_code_hash text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update oauth_codes set used_at = now()
   where code_hash = p_code_hash and used_at is null and expires_at > now();
  return found;
end $$;

-- The next refresh token of a key.
create or replace function put_oauth_refresh_token(p_agent_key uuid, p_client uuid,
                                                   p_token_hash text) returns void
  language sql security definer set search_path = public, pg_temp as $$
  select sweep_oauth();
  insert into oauth_refresh_tokens (agent_key, client, token_hash, expires_at)
  values (p_agent_key, p_client, p_token_hash, now() + interval '60 days');
  update oauth_clients set used_at = now()
   where id = p_client and (used_at is null or used_at < now() - interval '1 hour');
$$;

-- Ties the key the calling person just made to the code it was traded for, and gives it its first
-- refresh token. The code and the key's agent are both the caller's own.
create or replace function trade_oauth_code(p_code_hash text, p_agent_key uuid, p_token_hash text)
  returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_client uuid;
begin
  update oauth_codes o set agent_key = k.id
    from agent_keys k join principals a on a.id = k.agent_principal_id
   where o.code_hash = p_code_hash and o.used_at is not null and o.agent_key is null
     and o.workspace_id = app_workspace_id() and o.principal_id = app_principal_id()
     and k.id = p_agent_key and k.workspace_id = o.workspace_id
     and a.owner_principal_id = o.principal_id
  returning o.client into v_client;
  if not found then
    raise exception 'the code and the key are not the caller''s' using errcode = 'OB403';
  end if;
  perform put_oauth_refresh_token(p_agent_key, v_client, p_token_hash);
end $$;

-- Whose key a refresh token that still works renews, and for which app, without using it.
create or replace function open_oauth_refresh_token(p_token_hash text)
  returns table (client_id text, principal_id uuid, workspace_slug text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select c.client_id, a.owner_principal_id, w.slug
    from oauth_refresh_tokens t
    join oauth_clients c on c.id = t.client
    join agent_keys k on k.id = t.agent_key and k.revoked_at is null
    join principals a on a.id = k.agent_principal_id and a.deleted_at is null
    join workspaces w on w.id = k.workspace_id
   where t.token_hash = p_token_hash and t.used_at is null and t.expires_at > now()
$$;

-- Uses a refresh token of the calling person up, and gives its key a new secret, a new end and the
-- next token. No row when another use of the token won, or when the key was revoked meanwhile. The
-- key's scopes, its folder and a pause (91-key-pause.sql) stay.
create or replace function renew_oauth_key(p_token_hash text, p_next_hash text, p_secret_hash text,
                                           p_expires timestamptz)
  returns table (id uuid, key_id text, scopes text[])
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_client uuid;
begin
  update oauth_refresh_tokens t set used_at = now()
   where t.token_hash = p_token_hash and t.used_at is null and t.expires_at > now()
  returning t.agent_key, t.client into id, v_client;
  if not found then
    return;
  end if;
  update agent_keys k set secret_hash = p_secret_hash, expires_at = p_expires
    from principals a
   where k.id = renew_oauth_key.id and k.revoked_at is null and k.workspace_id = app_workspace_id()
     and a.id = k.agent_principal_id and a.deleted_at is null
     and a.owner_principal_id = app_principal_id()
  returning k.key_id, k.scopes into key_id, scopes;
  if not found then
    return;
  end if;
  perform put_oauth_refresh_token(id, v_client, p_next_hash);
  return next;
end $$;

-- The live key a code or a refresh token was used for already, and whose it is: a second use of
-- either ends it. No row for one that was never used, or whose key is over.
create or replace function spent_oauth_grant(p_hash text)
  returns table (principal_id uuid, workspace_slug text, agent_id uuid, key_id text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.owner_principal_id, w.slug, a.id, k.key_id
    from (select o.agent_key from oauth_codes o
           where o.code_hash = p_hash and o.used_at is not null
          union all
          select t.agent_key from oauth_refresh_tokens t
           where t.token_hash = p_hash and t.used_at is not null) spent
    join agent_keys k on k.id = spent.agent_key and k.revoked_at is null
    join principals a on a.id = k.agent_principal_id
    join workspaces w on w.id = k.workspace_id
$$;

revoke execute on function sweep_oauth(), keep_oauth_client(text, text, text[]),
  oauth_client(text), add_oauth_code(text, text, text, text, text[]), open_oauth_code(text),
  use_oauth_code(text), put_oauth_refresh_token(uuid, uuid, text),
  trade_oauth_code(text, uuid, text), open_oauth_refresh_token(text),
  renew_oauth_key(text, text, text, timestamptz), spent_oauth_grant(text) from public;
grant execute on function keep_oauth_client(text, text, text[]), oauth_client(text),
  add_oauth_code(text, text, text, text, text[]), open_oauth_code(text), use_oauth_code(text),
  trade_oauth_code(text, uuid, text), open_oauth_refresh_token(text),
  renew_oauth_key(text, text, text, timestamptz), spent_oauth_grant(text) to onebrain_app;
