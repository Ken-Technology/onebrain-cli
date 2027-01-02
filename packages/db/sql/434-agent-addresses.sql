-- DEV-34828: a fixed address for an agent. The table agent_addresses and the column
-- agent_sessions.fixed are in schema.ts; this file holds the rule for a name, who may give one, the
-- session that holds an address's mail, and what happens to it when its agent changes. Safe to run
-- again.
--
-- An agent that connects with nothing but a key or an OAuth sign-in has no process beside it, and a
-- new session with each connection. With a fixed address it has one session for good: a row of
-- agent_sessions whose address is the name and whose `fixed` is true, made here when the name is given,
-- so a message reaches it before its first call. Everything else about messages reads that row as it
-- reads any session: who may write to it, the access rules, the board, the 30 days.
--
-- Whose an address is (agent_addresses.principal_id): an agent of the workspace, which a key signs in
-- as, and so does an OAuth sign-in on a server with built-in sign-in (381-oauth.sql). Or a person who
-- is a member: on a server with an issuer an OAuth sign-in at /mcp is the person, and no agent stands
-- for the app that asked. Their address is that of the clients signed in as them that have no hooks.
--
-- The API's role only reads agent_addresses, and cannot write agent_sessions.fixed
-- (420-agent-messages.sql). The definers below are the one way in.
--
-- WHO HEARS WHAT at an address (from a security review). The session of an address is
-- `limited`, its own person's agents' alone, while no key of its agent opens everything: that is read
-- from the agent's keys whenever one is made, changed or revoked (agent_address_keys below), and never
-- from the key that calls, so a sender is told the same before and after any call. A key for a single
-- folder is the address only while the session is limited (folderKeyHas in sessions.ts of
-- packages/domain): at an open address it is refused. At one that closed it gets what its owner's
-- agents wrote and nothing else of what the address holds from before (heard.ts there), and what a
-- teammate wrote waits for a key that may hear it. An address goes when the last key of its agent is revoked.
--
-- WHOSE A NAME WAS (agent_address_past, schema.ts). A name that is given up, by its owner, by a rename,
-- with its agent or with its last key, is remembered with the owner it had. Only that owner takes it
-- again by themselves; to anybody else a workspace admin gives it. Else the next message to help-bot
-- would land with whoever took the name first. Whoever frees a name and whoever asks for it hold one
-- lock on it (agent_address_hold), so no request gets a name by asking while it is being freed.

-- THE RULE for a fixed address (packages/sdk/src/address.ts says the same to the command line, with
-- the same two lists, and packages/db/test/agent-addresses.test.ts holds the two together):
--   3 to 32 characters: lowercase letters, digits and single dashes;
--   it starts with a letter and ends with a letter or a digit;
--   it has a dash, or more than 6 characters: so none is shaped like a random address (k7f2, 4 to 6
--   characters without a dash), and none like a sub-agent's (k7f2.1);
--   it does not start with a word that means something else where an address stands, or that One
--   Brain's own words are from: orchestrator, sub-agent, one-brain, onebrain, system;
--   it is no name that reads as everybody, as the user or as the log: the second list, and log- with
--   a number;
--   without a dash it does not begin like a random address with a digit in it (k7f2abc): four to six
--   of a random address's characters, a digit among them. Without the digit it is a word (backend);
--   no word "you", "your" or "yours" in it: beside "'s agent" it would read as one of the words One
--   Brain itself uses for a sender ("your orchestrator").
-- The CHECK on the table holds the shape alone.
create or replace function agent_address_ok(p_address text) returns boolean
  language sql immutable set search_path = public, pg_temp as $$
  select coalesce(
    p_address ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'
    and length(p_address) between 3 and 32
    and (length(p_address) > 6 or position('-' in p_address) > 0)
    and not (select bool_or(starts_with(p_address, s)) from unnest(array['orchestrator', 'sub-agent', 'one-brain', 'onebrain', 'system']) s)
    and p_address <> all (array['everyone', 'all', 'all-agents', 'user', 'your-user', 'my-user', 'the-user', 'log'])
    and p_address !~ '^log-[0-9]+$'
    and p_address !~ '^(?=[a-z]{0,5}[2-9])[a-hjkmnp-z2-9]{4,6}[a-z0-9]*$'
    and not string_to_array(p_address, '-') && array['you', 'your', 'yours'],
    false)
$$;

-- A random address nobody has, for a session that gives its name back: six characters, where a new
-- session takes four or five (newAddress in packages/domain/src/messages/address.ts, its letters).
create or replace function agent_address_spare(p_workspace uuid) returns text
  language plpgsql volatile set search_path = public, pg_temp as $$
declare
  v_letters constant text := 'abcdefghjkmnpqrstuvwxyz23456789';
  v_address text;
begin
  loop
    select string_agg(substr(v_letters, 1 + floor(random() * length(v_letters))::int, 1), '')
      into v_address from generate_series(1, 6);
    exit when not exists (select 1 from agent_sessions
                           where workspace_id = p_workspace and address = v_address);
  end loop;
  return v_address;
end $$;

-- Ends the session behind an address and takes the name off it, so another session can have it. What
-- was written to and from it stays, under a random address of an agent that has ended. It has ended
-- for good: its name `fixed:` and its id stays, and by it the API hands what waited there to no key
-- (released in sessions.ts of packages/domain). This is the one function that clears `fixed`, which
-- apps/api/test/mcp/fixed-address-released.test.ts holds, with a case for each way that leads here.
--
-- THE LOCK ORDER of everything in this file: the keys of the agent (agent_keys), then the row of
-- agent_addresses, then the lock on a name (agent_address_hold), then the row of agent_sessions. The
-- delete of an agent, a key that changes, a member who leaves and a name that is given all take them
-- so, and cannot wait for each other in a circle.
create or replace function agent_address_release(p_id uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from agent_addresses a where a.id = p_id for update;
  update agent_sessions s
     set state = 'ended', ended_at = coalesce(s.ended_at, now()), fixed = false,
         address = agent_address_spare(s.workspace_id)
    from agent_addresses a
   where a.id = p_id and s.workspace_id = a.workspace_id and s.id = a.session_id;
  update agent_addresses set session_id = null where id = p_id;
end $$;

-- Holds names of a workspace until the transaction ends, in the order of the names: whoever frees a
-- name and whoever asks for it hold it, so the second reads what the first wrote, whose the name was
-- (agent_address_past), and not what was there before. Without it a PUT that waited for the name on the
-- unique index of agent_addresses had asked whose it was before it was freed, and got it.
create or replace function agent_address_hold(p_workspace uuid, variadic p_names text[]) returns void
  language plpgsql set search_path = public, pg_temp as $$
declare
  v_name text;
begin
  for v_name in select distinct n from unnest(p_names) n where n is not null order by n loop
    perform pg_advisory_xact_lock(
      hashtextextended('agent-address:' || p_workspace::text || ':' || v_name, 0));
  end loop;
end $$;

-- Whose a name is, for what happens to it once it is free: the person who owns the agent, a workspace
-- agent itself, a person themselves.
create or replace function agent_address_owner(p_principal uuid) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(p.owner_principal_id, p.id) from principals p where p.id = p_principal
$$;

-- Whether the session of this principal's address is its own person's agents' alone: an agent none of
-- whose keys opens everything. A key that has expired still counts: an app's key expires between two
-- refreshes (381-oauth.sql). A person signs in as themselves and has no key for one folder.
create or replace function agent_address_limited(p_workspace uuid, p_principal uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select p.kind = 'agent' from principals p where p.id = p_principal), false)
     and not exists (select 1 from agent_keys k
                      where k.workspace_id = p_workspace and k.agent_principal_id = p_principal
                        and k.revoked_at is null and k.path_prefix is null)
$$;

-- Takes a name from whoever has it, for good: the session behind it ends, and the name is remembered
-- with the owner it had (agent_address_past), so that nobody else takes it by themselves.
create or replace function agent_address_free(p_id uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid;
  v_name text;
begin
  select a.workspace_id, a.address into v_ws, v_name from agent_addresses a
   where a.id = p_id for update;
  if not found then
    return;
  end if;
  perform agent_address_hold(v_ws, v_name);
  insert into agent_address_past (workspace_id, address, owner_id)
  select a.workspace_id, a.address, agent_address_owner(a.principal_id)
    from agent_addresses a where a.id = p_id
  on conflict (workspace_id, address)
  do update set owner_id = excluded.owner_id, freed_at = now();
  perform agent_address_release(p_id);
  delete from agent_addresses where id = p_id;
end $$;

-- The session of an address: the one it has, while that is still its principal's, as the person it
-- counts as now (message_person() in 420-agent-messages.sql, said here for another principal: a
-- person is themselves), and has not ended. Else a new one, and the old one is released: a message
-- to the name must never reach a session of the person an agent counted as before.
--
-- A new session is `limited` while no key of its agent opens everything (agent_address_limited):
-- nobody but its own person's agents finds it or writes to it. agent_address_keys keeps that true
-- when the agent's keys change. No call changes it.
create or replace function agent_address_home(p_id uuid) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_address agent_addresses;
  v_person uuid;
  v_session uuid;
begin
  select * into v_address from agent_addresses where id = p_id for update;
  if v_address.principal_id is null then
    return null;
  end if;
  select coalesce(p.owner_principal_id, p.person_principal_id, p.id) into v_person
    from principals p where p.id = v_address.principal_id;
  if exists (select 1 from agent_sessions s
              where s.id = v_address.session_id and s.person_id = v_person and s.fixed
                and s.principal_id = v_address.principal_id and s.state <> 'ended') then
    return v_address.session_id;
  end if;
  perform agent_address_release(p_id);
  v_session := gen_random_uuid();
  insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                              harness, client_session, limited, state, fixed)
  values (v_session, v_address.workspace_id, v_address.address, v_address.principal_id,
          v_person, v_session, v_session, 'other', 'fixed:' || v_session,
          agent_address_limited(v_address.workspace_id, v_address.principal_id),
          'idle', true);
  -- Whom the address heard was its person's choice (set_agent_address_hears): another person starts
  -- with nobody, and the one before does not find the list again.
  update agent_addresses
     set session_id = v_session,
         hears = case when hears_for = v_person then hears else '{}' end,
         hears_for = case when hears_for = v_person then hears_for end
   where id = p_id;
  return v_session;
end $$;

-- Whether the calling person may give this principal an address in the current workspace. An agent
-- of it: whoever may revoke its keys, which is its owner or a workspace admin (agent_key_right in
-- 22-agent-owners.sql). A person who is a member of it: they themselves, or a workspace admin. Both
-- ask who signed in (app_principal_id) and never whom a key acts as, so no agent's key passes, its own
-- neither: an agent that could name itself could take a name others trust.
create or replace function agent_address_right(p_principal uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select case p.kind
             when 'agent' then agent_key_right(p.id) is not null
             else exists (select 1 from workspace_members m
                           where m.workspace_id = app_workspace_id() and m.principal_id = p.id)
                  and exists (select 1 from workspace_members m
                               where m.workspace_id = app_workspace_id()
                                 and m.principal_id = app_principal_id())
                  and (p.id = app_principal_id() or is_admin_person())
           end
      from principals p where p.id = p_principal and p.deleted_at is null), false)
$$;

-- Gives an agent of the current workspace, or a person in it, a fixed address, another one, or with
-- null none (agent_address_right says who may). Answers the address it has now. 22023 for a name the
-- rule refuses, 23505 for one that is taken, 42939 (reserved_name) for one that was another owner's and
-- that no workspace admin gives. Another name keeps the session and its mail, and the name it had is
-- remembered as its owner's.
create or replace function set_agent_address(p_principal uuid, p_address text) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_id uuid;
  v_old text;
  v_owner uuid := agent_address_owner(p_principal);
  v_was uuid;
begin
  if not agent_address_right(p_principal) then
    raise exception 'the agent''s owner, the person themselves or a workspace admin only'
      using errcode = 'OB403';
  end if;
  if not coalesce((select w.agent_messages from workspaces w where w.id = v_ws), false) then
    raise exception 'agent messages are off' using errcode = 'OB403';
  end if;
  select a.id, a.address into v_id, v_old from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = p_principal for update;
  if p_address is null then
    if v_id is not null then
      perform agent_address_free(v_id);
    end if;
    return null;
  end if;
  if not agent_address_ok(p_address) then
    raise exception 'not a fixed address' using errcode = '22023';
  end if;
  if v_old is distinct from p_address then
    -- The name it asks for and the one it gives up, held before anything is read of either: a name
    -- that is being freed at this moment is asked about once that has committed.
    perform agent_address_hold(v_ws, p_address, v_old);
    -- A name somebody had: its owner's again, or a workspace admin's to give.
    select t.owner_id into v_was from agent_address_past t
     where t.workspace_id = v_ws and t.address = p_address for update;
    if found and v_was is distinct from v_owner and not is_admin_person() then
      raise exception 'this address was another owner''s: a workspace admin only'
        using errcode = '42939';
    end if;
  end if;
  if v_id is null then
    insert into agent_addresses (workspace_id, address, principal_id, created_by)
    values (v_ws, p_address, p_principal, app_principal_id())
    returning id into v_id;
  elsif v_old <> p_address then
    insert into agent_address_past (workspace_id, address, owner_id)
    values (v_ws, v_old, v_owner)
    on conflict (workspace_id, address)
    do update set owner_id = excluded.owner_id, freed_at = now();
    update agent_addresses set address = p_address where id = v_id;
    update agent_sessions s set address = p_address
      from agent_addresses a
     where a.id = v_id and s.workspace_id = a.workspace_id and s.id = a.session_id and s.fixed;
  end if;
  -- It has an owner again: what it was before says nothing any more.
  delete from agent_address_past t where t.workspace_id = v_ws and t.address = p_address;
  perform agent_address_home(v_id);
  return p_address;
end $$;

-- A principal that is deleted gives its address back. An agent whose person changed (set_agent_person
-- and forget_agent_person in 390-agent-person.sql) counts as somebody else from then on, so its
-- address gets a new session at once, and nothing that was written to the old one reaches it.
create or replace function agent_address_follows() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  for v_id in select a.id from agent_addresses a where a.principal_id = new.id loop
    if new.deleted_at is not null then
      -- Its keys first, which delete_agent revokes next: a key that is revoked at this moment holds
      -- its own row and then asks for the address (agent_address_keys), so the address before the
      -- keys would be a circle.
      perform 1 from agent_keys k
        where k.workspace_id = new.workspace_id and k.agent_principal_id = new.id
        order by k.id for update;
      perform agent_address_free(v_id);
    else
      perform agent_address_home(v_id);
    end if;
  end loop;
  return null;
end $$;
select onebrain_deploy.trigger('principals', 'principals_agent_address', $ddl$
create trigger principals_agent_address after update of deleted_at, person_principal_id on principals
  for each row when (new.deleted_at is distinct from old.deleted_at
                     or new.person_principal_id is distinct from old.person_principal_id)
  execute function agent_address_follows()
$ddl$);

-- Who leaves a workspace has no address in it any more, and takes the keys of their agents with them
-- (101-members.sql), so those agents cannot call: their addresses go too.
create or replace function agent_address_member_left() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_principal uuid;
begin
  for v_id, v_principal in
      select a.id, a.principal_id from agent_addresses a join principals p on p.id = a.principal_id
       where a.workspace_id = old.workspace_id
         and old.principal_id in (p.id, p.owner_principal_id) loop
    -- The keys of the agent before its address, as everywhere (agent_address_follows).
    perform 1 from agent_keys k
      where k.workspace_id = old.workspace_id and k.agent_principal_id = v_principal
      order by k.id for update;
    perform agent_address_free(v_id);
  end loop;
  return null;
end $$;
select onebrain_deploy.trigger('workspace_members', 'workspace_members_agent_address', $ddl$
create trigger workspace_members_agent_address after delete on workspace_members
  for each row execute function agent_address_member_left()
$ddl$);

-- The keys of an agent that has an address. When the last of them is revoked the address goes: no
-- call can take what is written to it, and a key made later starts with a name its owner gives it
-- again. Else the session is its own person's agents' alone exactly while no key opens everything
-- (agent_address_limited). A session that closes so takes its talks with it (agent_sessions_hidden,
-- 428-agent-summaries.sql). The time a key expires at is not asked: see agent_address_limited.
create or replace function agent_address_keys() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  select a.id into v_id from agent_addresses a
   where a.workspace_id = new.workspace_id and a.principal_id = new.agent_principal_id for update;
  if v_id is null then
    return null;
  end if;
  if new.revoked_at is not null
     and not exists (select 1 from agent_keys k
                      where k.workspace_id = new.workspace_id
                        and k.agent_principal_id = new.agent_principal_id
                        and k.revoked_at is null) then
    perform agent_address_free(v_id);
    return null;
  end if;
  update agent_sessions s
     set limited = agent_address_limited(a.workspace_id, a.principal_id)
    from agent_addresses a
   where a.id = v_id and s.workspace_id = a.workspace_id and s.id = a.session_id and s.fixed
     and s.limited is distinct from agent_address_limited(a.workspace_id, a.principal_id);
  return null;
end $$;
select onebrain_deploy.trigger('agent_keys', 'agent_keys_agent_address', $ddl$
create trigger agent_keys_agent_address after insert or update of revoked_at, path_prefix on agent_keys
  for each row execute function agent_address_keys()
$ddl$);

-- DEV-34826: names the team agents that this agent's address also hears while it is closed to all but
-- its owner's (agent_address_hears, 420-agent-messages.sql). It widens who reaches a key for one
-- folder, so only the signed-in person the address answers for names one: its agent's owner, or for a
-- team agent the person picked for it, who has to be an admin ('own' of agent_webhook_right, 435; no
-- board, no key). A named team agent counts as nobody or as that same person. Naming
-- nobody only closes, so whoever may name the address does that too. An empty list is nobody.
create or replace function set_agent_address_hears(p_principal uuid, p_hears uuid[]) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_right text := agent_webhook_right(p_principal);
  v_hears uuid[] := coalesce(array(select distinct h from unnest(p_hears) h order by h), '{}');
begin
  if v_right is null or (cardinality(v_hears) > 0 and v_right <> 'own') then
    raise exception 'Only the person this address answers for names who else it hears'
      using errcode = '42501';
  end if;
  if exists (select 1 from unnest(v_hears) h
              where not exists (select 1 from principals p
                                 where p.id = h and p.workspace_id = app_workspace_id()
                                   and p.kind = 'agent' and p.owner_principal_id is null
                                   and p.deleted_at is null and p.id <> p_principal
                                   and (p.person_principal_id is null
                                        or p.person_principal_id = app_principal_id()))) then
    raise exception 'Only another team agent of this workspace can be named' using errcode = '22023';
  end if;
  update agent_addresses a
     set hears = v_hears,
         hears_for = case when cardinality(v_hears) > 0 then app_principal_id() end
   where a.workspace_id = app_workspace_id() and a.principal_id = p_principal;
end $$;
revoke execute on function set_agent_address_hears(uuid, uuid[]) from public;
grant execute on function set_agent_address_hears(uuid, uuid[]) to onebrain_app;

revoke execute on function agent_address_ok(text), agent_address_spare(uuid),
  agent_address_release(uuid), agent_address_home(uuid), agent_address_right(uuid),
  set_agent_address(uuid, text), agent_address_follows(), agent_address_member_left(),
  agent_address_owner(uuid), agent_address_limited(uuid, uuid), agent_address_free(uuid),
  agent_address_keys(), agent_address_hold(uuid, text[]) from public;
grant execute on function agent_address_ok(text), agent_address_right(uuid),
  set_agent_address(uuid, text) to onebrain_app;

select onebrain_deploy.row_security('agent_addresses');
select onebrain_deploy.row_security('agent_address_past');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on agent_addresses, agent_address_past from onebrain_app, onebrain_worker, onebrain_loop;

-- Who has which name is no more hidden than an agent's own name, which every person of the workspace
-- reads (GET agents). Whether a caller finds the session behind it, or may write to it, is the policy
-- of agent_sessions, as for any session.
select onebrain_deploy.policy('agent_addresses', 'agent_addresses_app', $ddl$
create policy agent_addresses_app on agent_addresses for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on agent_addresses to onebrain_app;

-- Whose a free name was is read and written by the definers above alone: no role has a grant on the
-- table, and the policy names the one workspace a row could ever be read in.
select onebrain_deploy.policy('agent_address_past', 'agent_address_past_app', $ddl$
create policy agent_address_past_app on agent_address_past for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
