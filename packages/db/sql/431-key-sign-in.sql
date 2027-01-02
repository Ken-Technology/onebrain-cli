-- DEV-33894: an agent key signs in with one statement. Until now it took three, each a transaction of
-- its own: resolve_agent_key and touch_agent_key (21-agent-keys.sql) and agent_key_pause
-- (91-key-pause.sql). Every request with a key pays for it, and one message is three requests. Safe to
-- run again.

-- What resolve_agent_key answers, under the same conditions, and three things more: the key's pause,
-- whether its workspace has agent messages on, and whether its use was noted within the last minute. It
-- runs before a workspace is known, so it is keyed by the key id alone and never calls
-- app_workspace_id(). Nothing keeps the answer: each request asks again, so a key that was revoked or
-- paused, a person who left, a new role or a switched setting holds from the next request on.
-- plpgsql, as Postgres 17 plans the body of an SQL function again on each call. resolve_agent_key and
-- agent_key_pause stay for the API that still runs while a deploy migrates.
create or replace function sign_in_agent_key(p_key_id text)
  returns table (key_id text, secret_hash text, scopes text[], path_prefix text, agent_id uuid,
                 agent_name text, workspace_id uuid, workspace_slug text, owner_kind text,
                 owner_principal_id uuid, owner_role text, paused_at timestamptz,
                 agent_messages boolean, use_noted boolean)
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return query
  select k.key_id, k.secret_hash, k.scopes, k.path_prefix, a.id, a.display_name,
         w.id, w.slug, a.owner_kind, a.owner_principal_id, m.role, k.paused_at,
         w.agent_messages, coalesce(k.last_used_at >= now() - interval '1 minute', false)
    from agent_keys k
    join principals a on a.id = k.agent_principal_id and a.kind = 'agent'
                     and a.workspace_id = k.workspace_id and a.deleted_at is null
    join workspaces w on w.id = k.workspace_id
    left join principals o on o.id = a.owner_principal_id and o.deleted_at is null
    left join workspace_members m on m.workspace_id = k.workspace_id and m.principal_id = o.id
   where k.key_id = p_key_id and k.revoked_at is null
     and (k.expires_at is null or k.expires_at > now());
end $$;

-- 21-agent-keys.sql's, at most one write a minute per key as there, but it waits for nobody: a row that
-- another request has locked is left alone. That one notes the use itself, or the next request does.
create or replace function touch_agent_key(p_key_id text) returns void
  language sql security definer set search_path = public, pg_temp as $$
  update agent_keys set last_used_at = now()
   where id = (select k.id from agent_keys k
                where k.key_id = p_key_id
                  and (k.last_used_at is null or k.last_used_at < now() - interval '1 minute')
                  for no key update skip locked)
$$;

-- Stops what was sent behind a sign-in that found no key. A key signs in with the first of several
-- statements that go out at once (askSigningIn, packages/db/src/client.ts): the others are on their way
-- before its answer is back, and without this one they ran with no workspace and committed. A job for
-- the queue needs none, nor does touch_agent_key above. After an error Postgres skips whatever follows
-- until the round trip ends and rolls back what ran before, so nothing of a refused key takes effect,
-- whatever its caller sent, and no caller has to see to that.
-- SQLSTATE OB401 (ours): a key that is refused. It is no bug, unlike OB001 (01-settings.sql), which the
-- statements behind such a key raised before. Postgres writes it to its log once for each refused
-- sign-in with statements behind it, with the statement and none of its values: an open line whose key
-- was revoked or expired raises one, and then ends. A request that signs in alone raises none.
-- Volatile, so Postgres calls it when a row asks for it and never while it plans.
create or replace function refuse_sign_in() returns uuid language plpgsql volatile as $$
begin
  raise exception 'the agent key did not sign in' using errcode = 'OB401';
end $$;

revoke execute on function sign_in_agent_key(text), touch_agent_key(text), refuse_sign_in()
  from public;
grant execute on function sign_in_agent_key(text), touch_agent_key(text), refuse_sign_in()
  to onebrain_app;
