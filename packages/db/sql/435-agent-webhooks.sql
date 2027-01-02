-- DEV-34829: the wake webhook of a fixed address. The tables agent_webhooks and agent_wakes are in
-- schema.ts; this file holds who may set a webhook, which message wakes, the line of an agent that
-- takes one task at a time, and what the worker writes of a call. Safe to run again.
--
-- An agent with a fixed address (434-agent-addresses.sql) has no process beside it, so nothing tells it
-- that a message came. With a webhook the worker calls an address its owner gave, and the agent then
-- takes the message through /mcp with its own rights. The call carries ids and names, and the text only
-- where the owner asked for that.
--
-- Who does what:
--   a send, when a message for the session of a fixed address is ready (agent_messages_notify in
--     420-agent-messages.sql): one row in agent_wakes, state `new`, and a NOTIFY. No lock, and nothing
--     for any other session;
--   an answer (agent_messages_wake_answered): the turn of its question ends;
--   the worker (packages/domain/src/messages/wake.ts), on that NOTIFY and every minute:
--     agent_wakes_settle(), under the lock of the webhook's row, decides what is called now and what
--     waits in line, then it calls, and agent_wake_result() writes what came of a call.
-- So the line of an address is decided in one place and one at a time, and no send waits for another.
--
-- The API's role only reads the two tables. A NOTIFY carries the workspace's id and nothing else.
--
-- WHO SETS ONE (the security check of pull request 1049, agent_webhook_right below). Only the person an
-- address answers for sets or changes its webhook and reads where it calls. A workspace admin who is
-- not that person switches it off or removes it, and no more: an admin who could point another person's
-- agent at a server of their own would learn who asks that agent and when. An address that answers for
-- no person, a team agent nobody was picked for, is set by who may name it, and never sends a text.
-- And never a board (app_board, 01-settings.sql), not for its person's own address either: a webhook
-- goes on when the board's sign-in is over, and the text of a message it carries is what the whole
-- person may read, where a board is an editor at most. As a board makes no key and no link.
-- HOW LONG ONE LIVES (the second security check of pull request 1049, agent_webhook_gives below). Only
-- while whoever gave where it calls could give it now. The worker asks before every call
-- (agent_wakes_settle, and the take in wake.ts): for one whose giver lost the role, left the workspace
-- or is not the person the address answers for any more, nothing is called and the webhook is removed
-- as a removal by hand removes it. And when the person an address answers for changes, to another
-- person or to nobody, its webhook goes whoever gave it (agent_webhook_person).
-- WHEN NOTHING IS CALLED: while no key of the agent can take a message (agent_address_takes), for a
-- message its address may not be handed any more under the access rules (takeCalls in wake.ts), and
-- for one the agent took already (A MESSAGE THE AGENT TOOK below).
-- A MESSAGE THE AGENT TOOK (the code review of pull request 1049). A message that was handed out, state
-- `delivered`, has reached the agent, whatever its receiver answered: one that starts the agent and
-- then answers late or with an error, or an agent that asked by itself between two tries. From then on
-- nothing is called for it, nobody is told that the agent could not be woken, and a question keeps
-- its turn until its answer or task_minutes, so the next one stays in line. Asked where a call is
-- taken (takeCalls in wake.ts), again when a try that failed is written (agent_wake_result), as the
-- agent may have taken it during that try, and where an asker is told (tellAskers in wake.ts).

-- Whether a message starts an idle agent: a question, an answer, what a person wrote on the board,
-- the notice that a question of its own gets no answer, and whatever its orchestrator wrote with the
-- tool. As `wakes` in packages/domain/src/messages/words.ts and `handOut` in take.ts say it for an open
-- line. `p_parent`: the receiver's orchestrator.
create or replace function agent_message_wakes(p_message agent_messages, p_parent uuid) returns boolean
  language sql immutable set search_path = public, pg_temp as $$
  select p_message.kind in ('question', 'answer')
      or p_message.by_person
      or (p_message.kind = 'notice' and p_message.reply_to is not null)
      or coalesce(p_message.from_id = p_parent and not p_message.by_terminal, false)
$$;

-- A message for the session of a fixed address is ready: when its address has a webhook that is on
-- and the message wakes, it gets its row. What becomes of it the worker decides (agent_wakes_settle).
-- A definer, as the notify it is called from: the sender may not see the receiver's rows. Answers
-- whether the message has a row: a value, so that the notify can ask in the statement it runs anyway.
create or replace function agent_wake_ready(p_message agent_messages, p_parent uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_address uuid;
begin
  if not agent_message_wakes(p_message, p_parent) then
    return false;
  end if;
  select a.id into v_address
    from agent_addresses a join agent_webhooks h on h.address_id = a.id
   where a.workspace_id = p_message.workspace_id and a.session_id = p_message.to_id and h.enabled;
  if v_address is null then
    return false;
  end if;
  insert into agent_wakes (workspace_id, address_id, message_id, task)
  values (p_message.workspace_id, v_address, p_message.id, p_message.kind = 'question')
  on conflict do nothing;
  perform pg_notify('agent_wakes', p_message.workspace_id::text);
  return true;
end $$;

-- A question got its answer: its turn is over, and the next in line can start. Whoever answered, an
-- agent, a person on the board, or an answer that waited for its check. One look into an index for a
-- question to an agent without a webhook, and no lock that another send could wait for.
create or replace function agent_wake_answered() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update agent_wakes k
     set closed_at = now(), closed_why = 'answered', tell = null, next_at = null,
         state = case when k.state in ('new', 'waiting', 'due') then 'dropped' else k.state end
   where k.message_id = new.id and k.closed_at is null;
  if found then
    perform pg_notify('agent_wakes', new.workspace_id::text);
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_wake_answered', $ddl$
create trigger agent_messages_wake_answered after update of answered_at on agent_messages
  for each row when (old.answered_at is null and new.answered_at is not null and new.kind = 'question')
  execute function agent_wake_answered()
$ddl$);

-- Nothing is called for an address any more: what waited is dropped, and whoever asked is told that
-- the agent could not be woken. Their questions stay at the address for its next call. What a pool
-- gave the address moves on to another member first, and its asker is told nothing
-- (agent_pool_off, 438-agent-pools.sql).
-- plpgsql, as that function is made by a later file: sql would look for it when this one is made.
create or replace function agent_wakes_off(p_address uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform agent_pool_off(p_address);
  update agent_wakes k
     set state = 'dropped', next_at = null, closed_at = now(), closed_why = 'off',
         tell = case when k.task then 'failed' end
   where k.address_id = p_address and k.state in ('new', 'waiting', 'due');
  update agent_wakes k set closed_at = now(), closed_why = 'off'
   where k.address_id = p_address and k.task and k.closed_at is null;
end $$;

-- What the calling person is to the webhook of a principal's fixed address in the current workspace:
--   'own'    the person the address answers for (the person of the session behind it): an agent's
--            owner, the person picked for a team agent, or the person themselves. Sets and changes all
--            of it, and reads where it calls;
--   'team'   the address answers for no person, a team agent nobody was picked for, and the caller may
--            name it, which is a workspace admin. Sets it and reads where it calls, as before the
--            security check. The text of a message never goes into its calls: no person's messages
--            are theirs to send on;
--   'admin'  may name the address and is not the person it answers for: switches it off or removes
--            it, and sees that it is there and what came of its calls. Never where it calls;
--   null     anybody else, and a principal without an address. Every key among them: whoever may name
--            an address is asked by who signed in (agent_address_right in 434), so no agent's key
--            passes, its own neither, and none for a single folder. And a board, whoever signed in
--            at it (WHO SETS ONE above).
-- The person picked for a team agent who is no admin may not name its address, so sets no webhook.
create or replace function agent_webhook_right(p_principal uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select case
           when app_board() or not agent_address_right(p_principal) then null
           when o.kind = 'user' and o.id = app_principal_id() then 'own'
           when s.id is null or o.kind is distinct from 'agent' then 'admin'
           else 'team'
         end
    from agent_addresses a
    left join agent_sessions s on s.workspace_id = a.workspace_id and s.id = a.session_id
    left join principals o on o.id = s.person_id
   where a.workspace_id = app_workspace_id() and a.principal_id = p_principal
$$;

-- THE ONE RULE for how long a webhook lives: whether this person could give the address of a fixed
-- address where to call, now. What agent_webhook_right says of whoever is signed in ('own' or 'team'),
-- said here of a person by their id, for where nobody is signed in: the worker before a call, and a
-- trigger. packages/db/test/agent-webhooks.test.ts holds the two together, person by person. A board
-- gives none, and that is asked of the caller alone: no webhook was given by one.
--   the address may be named by them: an agent's owner who is a member, a workspace admin for any
--     agent, a member for their own address (agent_address_right in 434, agent_key_right in 22);
--   and it answers for them, or for no person: a team agent nobody was picked for.
-- So not somebody who left the workspace or was deleted, not an admin who is none any more, for a team
-- agent or as the person picked for one, and not for an address that answers for somebody else now.
create or replace function agent_webhook_gives(p_person uuid, p_address uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select case p.kind
             when 'agent' then p.workspace_id = a.workspace_id
                               and (m.role = 'admin' or coalesce(p.owner_principal_id = g.id, false))
             else (p.id = g.id or m.role = 'admin')
                  and exists (select 1 from workspace_members pm
                               where pm.workspace_id = a.workspace_id and pm.principal_id = p.id)
           end
           and (o.id = g.id or o.kind = 'agent')
      from agent_addresses a
      join principals p on p.id = a.principal_id and p.deleted_at is null
      join agent_sessions s on s.workspace_id = a.workspace_id and s.id = a.session_id
      join principals o on o.id = s.person_id
      join principals g on g.id = p_person and g.kind = 'user' and g.deleted_at is null
      join workspace_members m on m.workspace_id = a.workspace_id and m.principal_id = g.id
     where a.id = p_address), false)
$$;

-- Takes the webhook of an address away, with its key: what waited is dropped, whoever asked is told
-- (agent_wakes_off), and the worker looks again. The one removal: by hand (remove_agent_webhook), by
-- the worker for one whose giver could not give it now (agent_webhooks_lapse), and when the person an
-- address answers for changes (the two triggers below). Answers whether there was one.
create or replace function agent_webhook_drop(p_address uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid;
begin
  delete from agent_webhooks h where h.address_id = p_address returning h.workspace_id into v_ws;
  if v_ws is null then
    return false;
  end if;
  perform agent_wakes_off(p_address);
  perform pg_notify('agent_wakes', v_ws::text);
  return true;
end $$;

-- Whether a call to this address can lead to anything: an agent takes its messages with a key, so
-- one of its keys has to be able to. Not one that is revoked or paused (a paused key is refused when it
-- takes, as when it sends), not one that has expired, unless what renews it is still good: an app's
-- key expires between two refreshes, and the call is what makes the app refresh it (381-oauth.sql).
-- And not one for a single folder while the address is open, which is no key of the address then
-- (folderKeyHas in sessions.ts of packages/domain, the one door). A person signs in as themselves and
-- has no key. While this is false nothing is called for the address and its line stands still, with
-- nobody told, as without a webhook: agent_wakes_settle and takeCalls ask it, and agent_keys_wake
-- below tells the worker when a key changes.
create or replace function agent_address_takes(p_address uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select p.kind <> 'agent'
        or exists (select 1 from agent_keys k
                    where k.workspace_id = a.workspace_id and k.agent_principal_id = a.principal_id
                      and k.revoked_at is null and k.paused_at is null
                      and (k.path_prefix is null or coalesce(s.limited, false))
                      and (k.expires_at is null or k.expires_at > now()
                           or exists (select 1 from oauth_refresh_tokens t
                                       where t.agent_key = k.id and t.used_at is null
                                         and t.expires_at > now())))
      from agent_addresses a
      join principals p on p.id = a.principal_id
      left join agent_sessions s on s.workspace_id = a.workspace_id and s.id = a.session_id
     where a.id = p_address), false)
$$;

-- A key of an agent was made or changed: where its address has a webhook, the worker looks again, as
-- calls that were held back may go out now.
create or replace function agent_keys_wake() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from agent_addresses a join agent_webhooks h on h.address_id = a.id
              where a.workspace_id = new.workspace_id
                and a.principal_id = new.agent_principal_id) then
    perform pg_notify('agent_wakes', new.workspace_id::text);
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_keys', 'agent_keys_wake', $ddl$
create trigger agent_keys_wake
  after insert or update of revoked_at, paused_at, expires_at, path_prefix on agent_keys
  for each row execute function agent_keys_wake()
$ddl$);

-- Sets the webhook of the fixed address of an agent of the current workspace, or of a person in it
-- (agent_webhook_right says who, and what each may). `p_id`: the row's id, which the address and the
-- key were encrypted for: a new one, or the one the webhook has. `p_url` and `p_key` null: as they
-- are. Every other null: as it is, or its default. Answers the row's id. 23503 for a principal without
-- an address, 40001 when the row is not the one the caller read, and OB403 for what the caller may
-- not do: for an admin who is not the person the address answers for, all but `p_enabled` false alone.
--
-- set_by is who gave the address it calls now, and stays when anything else changes.
--
-- The text of a message goes into a call only where the person the address answers for said so, and
-- only to an address that same person gave: `p_text` true is stored together with an address in the
-- same call, or for the address they gave before. Else the text would go to an address somebody else
-- chose, and they would read that person's messages there. The same is asked again before each call
-- (takeCalls in packages/domain/src/messages/wake.ts).
create or replace function set_agent_webhook(p_principal uuid, p_id uuid, p_url bytea, p_key bytea,
                                             p_enabled boolean, p_one boolean, p_minutes integer,
                                             p_text boolean) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_address uuid;
  v_right text;
  v_hook agent_webhooks;
begin
  if not agent_address_right(p_principal) then
    raise exception 'the agent''s owner, the person themselves or a workspace admin only'
      using errcode = 'OB403';
  end if;
  if not coalesce((select w.agent_messages from workspaces w where w.id = v_ws), false) then
    raise exception 'agent messages are off' using errcode = 'OB403';
  end if;
  select a.id into v_address from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = p_principal for update;
  if v_address is null then
    raise exception 'no fixed address' using errcode = '23503';
  end if;
  v_right := agent_webhook_right(p_principal);
  if v_right is null
     or (v_right = 'admin'
         and (p_enabled is not false
              or num_nonnulls(p_url, p_key, p_one, p_minutes, p_text) > 0)) then
    raise exception 'only the person the address answers for sets its webhook: a workspace admin switches it off or removes it'
      using errcode = 'OB403';
  end if;
  if p_text and v_right <> 'own' then
    raise exception 'only the person the address answers for puts the text of their messages into the call'
      using errcode = 'OB403';
  end if;
  select * into v_hook from agent_webhooks h where h.address_id = v_address for update;
  if v_hook.id is null then
    if p_url is null or p_key is null then
      raise exception 'a new webhook needs its address and its key' using errcode = '22023';
    end if;
    insert into agent_webhooks (id, workspace_id, address_id, url_enc, key_enc, enabled, one_at_a_time,
                                task_minutes, send_text, set_by)
    values (p_id, v_ws, v_address, p_url, p_key, coalesce(p_enabled, true), coalesce(p_one, true),
            coalesce(p_minutes, 120), coalesce(p_text, false), app_principal_id());
    return p_id;
  end if;
  if v_hook.id <> p_id then
    raise exception 'the webhook changed meanwhile' using errcode = '40001';
  end if;
  -- An address with the key of another one would send that key to whoever has the new address.
  if (p_url is null) <> (p_key is null) then
    raise exception 'an address and its key come together' using errcode = '22023';
  end if;
  if p_text and p_url is null and v_hook.set_by is distinct from app_principal_id() then
    raise exception 'the text goes only to an address the same person gave: give the address and its key with it'
      using errcode = 'OB403';
  end if;
  update agent_webhooks h
     set url_enc = coalesce(p_url, h.url_enc), key_enc = coalesce(p_key, h.key_enc),
         enabled = coalesce(p_enabled, h.enabled), one_at_a_time = coalesce(p_one, h.one_at_a_time),
         task_minutes = coalesce(p_minutes, h.task_minutes),
         -- Only for an address that the person the address answers for gave, now or before.
         send_text = case when v_right = 'admin' then h.send_text
                          when v_right = 'own' and (p_url is not null or h.set_by = app_principal_id())
                            then coalesce(p_text, h.send_text)
                          else false end,
         -- Switched on, or given another address: it starts with no failure behind it.
         failing_since = case when coalesce(p_enabled, h.enabled) and (not h.enabled or p_url is not null)
                              then null else h.failing_since end,
         off_why = case when coalesce(p_enabled, h.enabled) then null else h.off_why end,
         off_at = case when coalesce(p_enabled, h.enabled) then null
                       when h.enabled then now() else h.off_at end,
         owner_told_at = case when coalesce(p_enabled, h.enabled) then null else h.owner_told_at end,
         set_by = case when p_url is not null then app_principal_id() else h.set_by end,
         updated_at = now()
   where h.id = v_hook.id;
  if v_hook.enabled and p_enabled is false then
    perform agent_wakes_off(v_address);
  end if;
  -- The line may move: one task at a time went off, or the time of a task is shorter now.
  perform pg_notify('agent_wakes', v_ws::text);
  return v_hook.id;
end $$;

-- Takes the webhook of a principal's fixed address away, with its key: whoever may name the address,
-- so the person it answers for and a workspace admin (agent_webhook_right, every word but null). The
-- calls that were made stay with the address. Answers whether there was one.
create or replace function remove_agent_webhook(p_principal uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_address uuid;
begin
  if app_board() or not agent_address_right(p_principal) then
    raise exception 'the agent''s owner, the person themselves or a workspace admin only'
      using errcode = 'OB403';
  end if;
  select a.id into v_address from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = p_principal for update;
  return agent_webhook_drop(v_address);
end $$;

-- An address got another session (agent_address_home in 434): its session had ended, or a way that
-- the trigger below does not see made somebody else answer for it. A webhook whose address was given by
-- somebody who could not give it now goes, with its key (agent_webhook_gives): else the person before
-- would still be called, with who asks the agent and when, and the person after would read an address
-- that is not theirs. And no text goes on to an address that the person it answers for did not give.
-- No audit event of its own: whatever changed the session records one, and the log's lock is taken
-- last (agent_wake_result).
create or replace function agent_webhook_follows() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from agent_webhooks h
              where h.address_id = new.id and not agent_webhook_gives(h.set_by, h.address_id)) then
    perform agent_webhook_drop(new.id);
  end if;
  update agent_webhooks h set send_text = false
    from agent_sessions s
   where h.address_id = new.id and h.send_text
     and s.id = new.session_id and s.person_id is distinct from h.set_by;
  return null;
end $$;
select onebrain_deploy.trigger('agent_addresses', 'agent_addresses_webhook', $ddl$
create trigger agent_addresses_webhook after update of session_id on agent_addresses
  for each row when (new.session_id is not null and new.session_id is distinct from old.session_id)
  execute function agent_webhook_follows()
$ddl$);

-- The person a workspace agent answers for changed: another one was picked, the one it had was
-- unpicked or left the workspace, or one was picked where there was none (set_agent_person and
-- forget_agent_person in 390-agent-person.sql). The webhook of its address goes, whoever gave it and
-- whatever they may do now: after such a change nobody reads where somebody else said it calls, the
-- workspace's admins neither when the address is nobody's again, and nobody is called at an address
-- they gave as somebody the agent no longer answers for. Whoever may set it now gives it again. The
-- address's row first, as set_agent_webhook takes it. No audit event of its own: the change of the
-- person records one (agent.person).
create or replace function agent_webhook_person() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_address uuid;
begin
  for v_address in select a.id from agent_addresses a where a.principal_id = new.id for update loop
    perform agent_webhook_drop(v_address);
  end loop;
  return null;
end $$;
select onebrain_deploy.trigger('principals', 'principals_agent_webhook', $ddl$
create trigger principals_agent_webhook after update of person_principal_id on principals
  for each row when (new.person_principal_id is distinct from old.person_principal_id)
  execute function agent_webhook_person()
$ddl$);

-- The worker, for the current workspace, at the end of agent_wakes_settle: of these addresses, the
-- webhooks go whose giver could not give them now (agent_webhook_gives, asked again here, so the
-- worker's role removes no other). Removed as by hand (agent_webhook_drop), each with the audit event
-- a removal by hand records, from One Brain itself and with why. The events last, when every webhook
-- is gone: the log's lock is the last one, as a send takes it and as a notice does (count_agent_message).
-- Answers how many went.
create or replace function agent_webhooks_lapse(p_addresses uuid[]) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_address uuid;
  v_gone uuid[] := '{}';
begin
  for v_address in
    select h.address_id from agent_webhooks h
     where h.workspace_id = v_ws and h.address_id = any (p_addresses)
       and not agent_webhook_gives(h.set_by, h.address_id)
     order by h.id
       for update of h
  loop
    if agent_webhook_drop(v_address) then
      v_gone := v_gone || v_address;
    end if;
  end loop;
  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id, request_id, detail)
  select v_ws,
         coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
         null,
         'agent.webhook',
         case p.kind when 'agent' then 'agent' else 'member' end,
         a.principal_id,
         coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
         jsonb_build_object('removed', true, 'why', 'giver')
    from agent_addresses a join principals p on p.id = a.principal_id
   where a.id = any (v_gone)
   order by a.id;
  return cardinality(v_gone);
end $$;

-- The worker, for the current workspace: decides what is called now and what waits in line. For each
-- webhook that has something to decide, under the lock of its row, so one address is decided by one
-- transaction at a time:
--   a task whose time is up gives its turn back (task_minutes after its turn began);
--   a message that is no question is due at once, and so is every question of an agent that does not
--     take one task at a time;
--   of the questions of one that does, the oldest is due when no other has its turn, and each other
--     one waits and has its asker told its place: 2 for the first that waits.
-- A row whose address has no webhook any more, or one that is off, is dropped. A webhook that has
-- anything to call and whose giver could not give it now is removed, with all that waits for it
-- (agent_webhook_gives, agent_webhooks_lapse): asked here before anything of it is made due, under the
-- same lock, and removed at the end, when the locks of every other webhook are held, so two workers
-- take them in one order. An address whose agent has no key that can take a message is left as it
-- is, its line and the time of its task too, until one can (agent_address_takes). Answers how many
-- rows it changed, and webhooks it removed. Security invoker: the worker's policies are its limits.
--
-- A task has task_minutes, any whole number a person typed, up to the largest an integer holds: about
-- 4,083 years, which Postgres still counts back from now (its timestamps begin 4713 BC), so no number
-- stops the line with an error (packages/db/test/agent-webhooks.test.ts).
create or replace function agent_wakes_settle() returns integer
  language plpgsql set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_hook record;
  v_wake record;
  v_before integer;
  v_changed integer := 0;
  v_rows integer;
  v_lapsed uuid[] := '{}';
begin
  update agent_wakes k
     set state = 'dropped', next_at = null, closed_at = now(), closed_why = 'off',
         tell = case when k.task then 'failed' end
   where k.workspace_id = v_ws and k.state in ('new', 'waiting', 'due')
     and not exists (select 1 from agent_webhooks h where h.address_id = k.address_id and h.enabled);
  get diagnostics v_changed = row_count;

  for v_hook in
    select h.id, h.address_id, h.one_at_a_time, h.task_minutes, h.set_by
      from agent_webhooks h
     where h.workspace_id = v_ws and h.enabled
       and exists (select 1 from agent_wakes k
                    where k.address_id = h.address_id
                      and (k.state in ('new', 'waiting', 'due') or (k.task and k.closed_at is null)))
     order by h.id
       for update of h
  loop
    if not agent_webhook_gives(v_hook.set_by, v_hook.address_id) then
      v_lapsed := v_lapsed || v_hook.address_id;
      continue;
    end if;
    continue when not agent_address_takes(v_hook.address_id);

    update agent_wakes k set closed_at = now(), closed_why = 'time'
     where k.address_id = v_hook.address_id and k.task and k.closed_at is null
       and k.state in ('due', 'called')
       and k.opened_at <= now() - make_interval(mins => v_hook.task_minutes);
    get diagnostics v_rows = row_count;
    v_changed := v_changed + v_rows;

    update agent_wakes k
       set state = 'due', next_at = now(), tell = null,
           opened_at = case when k.task then now() end
     where k.address_id = v_hook.address_id
       and ((k.state = 'new' and not k.task)
            or (k.state in ('new', 'waiting') and not v_hook.one_at_a_time));
    get diagnostics v_rows = row_count;
    v_changed := v_changed + v_rows;
    continue when not v_hook.one_at_a_time;

    select count(*) into v_before from agent_wakes k
     where k.address_id = v_hook.address_id and k.task and k.closed_at is null
       and k.state in ('due', 'called');
    for v_wake in
      select k.id, k.state from agent_wakes k
       where k.address_id = v_hook.address_id and k.task and k.state in ('new', 'waiting')
       order by k.created_at, k.id
    loop
      if v_before = 0 then
        update agent_wakes k set state = 'due', next_at = now(), opened_at = now(), tell = null
         where k.id = v_wake.id;
        v_changed := v_changed + 1;
      elsif v_wake.state = 'new' then
        update agent_wakes k set state = 'waiting', place = v_before + 1, tell = 'place'
         where k.id = v_wake.id;
        v_changed := v_changed + 1;
      end if;
      v_before := v_before + 1;
    end loop;
  end loop;
  if cardinality(v_lapsed) > 0 then
    v_changed := v_changed + agent_webhooks_lapse(v_lapsed);
  end if;
  return v_changed;
end $$;

-- The worker, for the current workspace: what came of one call. `p_fault` null: the webhook took it
-- (a 2xx). Else why it failed, and `p_retry_seconds` until the next try, null to give up: the asker of
-- a question is then told, and its turn is over.
--
-- A try that failed, or that was never made (`gone`), for a message the agent took meanwhile: it has
-- reached the agent, so there is no next try and nobody to tell. A question's row is `called` and its
-- turn stays open, any other message's is `dropped`, and the answer is `reached`. It says nothing
-- about the address: failing_since stays as it is.
--
-- A webhook whose calls all failed for a day switches itself off: the first failure since the last
-- call that was taken is its failing_since, and a failure a day or more after it ends it. What waited
-- is dropped, and one audit event says so, which names no address and no key. Answers the row's state
-- now, `off` when the webhook went off with it, `reached` as above, `moved` for a failed call for a
-- question of a pool, which goes to another member, and null for a row that is not due any more.
create or replace function agent_wake_result(p_wake uuid, p_status integer, p_fault text,
                                             p_retry_seconds integer) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_address uuid;
  v_hook agent_webhooks;
  v_state text;
  v_pool boolean := false;
  v_message uuid;
begin
  select k.address_id into v_address from agent_wakes k where k.workspace_id = v_ws and k.id = p_wake;
  -- The webhook's row first, as agent_wakes_settle takes them.
  select * into v_hook from agent_webhooks h where h.address_id = v_address for update;
  select k.state, k.message_id into v_state, v_message from agent_wakes k
   where k.workspace_id = v_ws and k.id = p_wake for update;
  if v_state is distinct from 'due' then
    return null;
  end if;
  if p_fault is not null
     and exists (select 1 from agent_messages m
                  where m.workspace_id = v_ws and m.id = v_message and m.state = 'delivered') then
    update agent_wakes k
       set state = case when k.task then 'called' else 'dropped' end, next_at = null, tell = null,
           -- What the last try answered. `gone`: none was made, so what the one before said stays.
           status = case when p_fault = 'gone' then k.status else p_status end,
           fault = case when p_fault = 'gone' then k.fault else p_fault end
     where k.id = p_wake;
    return 'reached';
  end if;
  if p_fault is null then
    update agent_wakes k set state = 'called', status = p_status, fault = null, next_at = null
     where k.id = p_wake;
    update agent_webhooks h set failing_since = null
     where h.id = v_hook.id and h.failing_since is not null;
    perform agent_pool_called(v_address);
    return 'called';
  end if;
  -- Nothing was sent: the message or the webhook is gone. That says nothing about the address.
  if p_fault = 'gone' then
    update agent_wakes k
       set state = 'failed', status = null, fault = p_fault, next_at = null,
           closed_at = case when k.task then coalesce(k.closed_at, now()) end,
           closed_why = case when k.task then coalesce(k.closed_why, 'failed') end
     where k.id = p_wake;
    return 'failed';
  end if;
  -- A member of a pool (438-agent-pools.sql) gets no task of the pool until its next try is due. A
  -- question that came through the pool is not tried here again: it moves on to another member, and
  -- its asker is told only when none can take it (movePoolTasks in packages/domain).
  v_pool := agent_pool_failed(p_wake);
  if v_pool then
    p_retry_seconds := null;
  end if;
  if v_hook.id is not null and v_hook.enabled
     and coalesce(v_hook.failing_since, now()) <= now() - interval '1 day' then
    update agent_wakes k
       set state = 'failed', status = p_status, fault = p_fault, next_at = null,
           closed_at = case when k.task then coalesce(k.closed_at, now()) end,
           closed_why = case when k.task then coalesce(k.closed_why, 'failed') end,
           tell = case when k.task and not v_pool then 'failed' end
     where k.id = p_wake;
    update agent_webhooks h
       set enabled = false, off_why = 'failed', off_at = now(), owner_told_at = null, updated_at = now()
     where h.id = v_hook.id;
    perform agent_wakes_off(v_address);
    -- The log's lock last, as a send takes it.
    insert into audit_events
      (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id, request_id, detail)
    values (
      v_ws,
      coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
      null,
      'agent.webhook',
      'agent_address',
      v_address,
      coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
      jsonb_build_object('on', false, 'why', 'failed', 'failingSince', v_hook.failing_since));
    return 'off';
  end if;
  update agent_webhooks h set failing_since = now() where h.id = v_hook.id and h.failing_since is null;
  if p_retry_seconds is null then
    update agent_wakes k
       set state = 'failed', status = p_status, fault = p_fault, next_at = null,
           closed_at = case when k.task then coalesce(k.closed_at, now()) end,
           closed_why = case when k.task then coalesce(k.closed_why, 'failed') end,
           tell = case when k.task and not v_pool then 'failed' end
     where k.id = p_wake;
    return case when v_pool then 'moved' else 'failed' end;
  end if;
  update agent_wakes k
     set status = p_status, fault = p_fault, next_at = now() + make_interval(secs => p_retry_seconds)
   where k.id = p_wake;
  return 'due';
end $$;

-- The workspaces in which the worker has something to do for a webhook, ids alone: a row it has not
-- looked at, a call that is due, an asker or an owner to tell, a task whose time is up, and a line in
-- which nobody has a turn. Not one whose messages are off, or that is being deleted: what waits there
-- goes on when they are on again. Nor for an address whose agent has no key that can take a message
-- (agent_address_takes): its rows wait, and a key that changes tells the worker (agent_keys_wake).
create or replace function agent_wakes_pending() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select w.id from workspaces w
   where w.agent_messages and w.delete_requested_at is null
     and (exists (select 1 from agent_wakes k
                   where k.workspace_id = w.id
                     and (k.tell is not null
                          or ((k.state = 'new' or (k.state = 'due' and k.next_at <= now()))
                              and agent_address_takes(k.address_id))))
          or exists (select 1 from agent_webhooks h
                      where h.workspace_id = w.id
                        and ((h.off_why = 'failed' and h.owner_told_at is null)
                             or ((exists (select 1 from agent_wakes k
                                           where k.address_id = h.address_id and k.task
                                             and k.closed_at is null and k.state in ('due', 'called')
                                             and k.opened_at <= now() - make_interval(mins => h.task_minutes))
                                  or (exists (select 1 from agent_wakes k
                                               where k.address_id = h.address_id and k.state = 'waiting')
                                      and not exists (select 1 from agent_wakes k
                                                       where k.address_id = h.address_id and k.task
                                                         and k.closed_at is null
                                                         and k.state in ('due', 'called'))))
                                 and h.enabled and agent_address_takes(h.address_id)))))
$$;

-- Every minute's run: the rows of calls that are over and older than 30 days go, as the text of the
-- messages they were for does (427-agent-message-expire.sql), at most p_limit a run. Ids and numbers
-- alone, so no audit event. Answers how many. The ids are read into an array first: as `in (select ...
-- limit)` Postgres may read the rows again for each one it deletes, and then deletes more than that.
create or replace function agent_wakes_prune(p_limit integer) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_gone integer;
begin
  delete from agent_wakes k
   where k.id = any (array(select o.id from agent_wakes o
                            where o.created_at < now() - interval '30 days'
                              and o.state in ('called', 'failed', 'dropped') and o.tell is null
                              and (not o.task or o.closed_at is not null)
                            order by o.created_at limit p_limit
                              for update skip locked));
  get diagnostics v_gone = row_count;
  return v_gone;
end $$;

revoke execute on function agent_message_wakes(agent_messages, uuid),
  agent_wake_ready(agent_messages, uuid), agent_wake_answered(), agent_wakes_off(uuid),
  agent_webhook_right(uuid), agent_address_takes(uuid), agent_keys_wake(), agent_webhook_follows(),
  agent_webhook_gives(uuid, uuid), agent_webhook_drop(uuid), agent_webhook_person(),
  agent_webhooks_lapse(uuid[]),
  set_agent_webhook(uuid, uuid, bytea, bytea, boolean, boolean, integer, boolean),
  remove_agent_webhook(uuid), agent_wakes_settle(), agent_wake_result(uuid, integer, text, integer),
  agent_wakes_pending(), agent_wakes_prune(integer) from public;
grant execute on function agent_webhook_right(uuid), agent_address_takes(uuid),
  set_agent_webhook(uuid, uuid, bytea, bytea, boolean, boolean, integer, boolean),
  remove_agent_webhook(uuid) to onebrain_app;
grant execute on function agent_address_takes(uuid), agent_webhook_gives(uuid, uuid),
  agent_webhooks_lapse(uuid[]), agent_wakes_settle(),
  agent_wake_result(uuid, integer, text, integer), agent_wakes_pending(), agent_wakes_prune(integer)
  to onebrain_worker;

select onebrain_deploy.row_security('agent_webhooks');
select onebrain_deploy.row_security('agent_wakes');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on agent_webhooks, agent_wakes from onebrain_app, onebrain_worker, onebrain_loop;

-- That an address has a webhook, whether it is on and what its calls answered is no more hidden than
-- the address, which every person of the workspace reads. Where it calls and with which key is
-- encrypted, and only who may set it is shown the first (getWebhook in
-- packages/domain/src/messages/webhook.ts), nobody the second.
select onebrain_deploy.policy('agent_webhooks', 'agent_webhooks_app', $ddl$
create policy agent_webhooks_app on agent_webhooks for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_webhooks', 'agent_webhooks_worker', $ddl$
create policy agent_webhooks_worker on agent_webhooks for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_wakes', 'agent_wakes_app', $ddl$
create policy agent_wakes_app on agent_wakes for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_wakes', 'agent_wakes_worker', $ddl$
create policy agent_wakes_worker on agent_wakes for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on agent_webhooks, agent_wakes to onebrain_app;
grant select, update (owner_told_at) on agent_webhooks to onebrain_worker;
grant select, update (state, place, tell, attempts, next_at, called_at, status, fault, opened_at,
                      closed_at, closed_why)
  on agent_wakes to onebrain_worker;
-- The worker reads whose an address is, to tell its owner (wake.ts).
select onebrain_deploy.policy('agent_addresses', 'agent_addresses_worker', $ddl$
create policy agent_addresses_worker on agent_addresses for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on agent_addresses to onebrain_worker;
