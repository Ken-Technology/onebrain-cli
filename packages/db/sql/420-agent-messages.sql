-- DEV-33599: messages between AI agents. The tables are in schema.ts; this file holds the workspace
-- setting, whose agent a caller counts as, the policies and grants, and the NOTIFY that wakes the
-- open line of a session. Safe to run again.
--
-- A message's text and a session's task line are content: encrypted, and never in a NOTIFY, which
-- anybody connected to the database can hear. It carries two ids.

-- A deleted orchestrator leaves the sessions it started in place, with nobody above them. Drizzle
-- cannot write "on delete set null (column)" (04-foreign-keys.sql).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'agent_sessions_parent_fk') then
    alter table agent_sessions add constraint agent_sessions_parent_fk
      foreign key (workspace_id, parent_id) references agent_sessions (workspace_id, id)
      on delete set null (parent_id);
  end if;
end $$;

-- Whose agent the caller counts as. A person is themselves, a person's agent is that person, and an
-- agent of the workspace is the person an admin picked for it (390-agent-person.sql), else itself.
-- A definer: a caller does not see every principal. plpgsql, as it keeps its plan: the policies ask this
-- in each statement, and a definer in sql is planned anew each time, for longer than it runs.
create or replace function message_person() returns uuid
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return (select coalesce(p.owner_principal_id, p.person_principal_id, p.id)
            from principals p where p.id = app_principal_id());
end $$;

revoke execute on function message_person() from public;
grant execute on function message_person() to onebrain_app;

-- THE ONE PLACE that says who a person's own agents are (DEV-33773).
-- A folder marked private, and a key that opens one folder, keep a session to its person's own agents:
-- the person, and the agents that person owns. A team agent is none of them. It counts as its person
-- (message_person()), and of what that person keeps to their own agents it has what anybody else's
-- agent has, as in memory, where it gets nothing from the person who answers for it
-- (390-agent-person.sql). What is its own stays: a session its own key registered, and a message such a
-- session sent or was handed. Its person reads those, as the person's own agents do.
--
-- Four functions say it, and every reader asks one of them instead of comparing people itself:
-- agent_own for a session, message_own() for the caller, agent_team_reads for a row with an audience,
-- and agent_team_told for what a model wrote about a talk.
--
-- Whether somebody is one of the own agents of a session's person. `p_person` and `p_key`: whose the
-- session is, and the key that registered it (person_id, principal_id). `p_by` and `p_as`: who the one
-- that asks counts as, and whose access it reads with. For a caller those are message_person() and
-- app_acts_as(), for another session its person_id and agent_session_reader
-- (425-agent-message-access.sql): the person for them and for their agents, a team agent itself. So
-- the person and their agents are own to every session of theirs, a team agent only to those of its
-- own key. No select and no setting, and `p_by` and `p_as` once each: the planner writes it into the
-- statement that asks.
create or replace function agent_own(p_person uuid, p_key uuid, p_by uuid, p_as uuid) returns boolean
  language sql immutable as $$
  select p_by = p_person and coalesce(p_as in (p_person, p_key), false)
$$;
-- The same about all that is a person's, whatever key it has: agent_own(p_me, null, p_me, p_as).
-- `p_me`: message_person(), `p_as`: app_acts_as(). Each once, so that a statement which read its
-- person already asks without reading it again.
create or replace function agent_own(p_me uuid, p_as uuid) returns boolean
  language sql immutable as $$
  select coalesce(p_as = p_me, false)
$$;

-- DEV-34826: the one way past "its person's own agents alone" besides being one of them. The person a
-- fixed address answers for may name team agents that it also hears (set_agent_address_hears,
-- 434-agent-addresses.sql). True for the session of such an address (`p_session`) and the key of a
-- named team agent (`p_key`): then that agent sees the address and writes to it, and the address
-- hears it and writes to it. Only for the limit of a key for one folder, not for an address that is private,
-- and only while the address still answers for the person who named the agent and they could still
-- name it, as for a webhook (agent_webhook_gives, 435-agent-webhooks.sql). Not for a team agent
-- that counts as somebody else, who would read what is said. A definer: a caller does not see every
-- principal.
create or replace function agent_address_hears(p_session uuid, p_key uuid) returns boolean
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return exists (
    select 1 from agent_addresses a
      join agent_sessions s on s.workspace_id = a.workspace_id and s.id = a.session_id
      join principals p on p.id = p_key
     where a.workspace_id = app_workspace_id() and a.session_id = p_session
       and p_key = any (a.hears) and a.hears_for = s.person_id and s.fixed and not s.private
       and p.workspace_id = a.workspace_id and p.kind = 'agent' and p.owner_principal_id is null
       and p.deleted_at is null
       and (p.person_principal_id is null or p.person_principal_id = a.hears_for)
       and agent_webhook_gives(a.hears_for, a.id));
end $$;
revoke execute on function agent_address_hears(uuid, uuid) from public;
grant execute on function agent_address_hears(uuid, uuid) to onebrain_app, onebrain_worker;

-- The team agents that the address of `p_principal` hears now, by name, or null for none. For GET
-- agents: an admin who is not the address's person does not see its session, and may clear the list.
create or replace function agent_address_hearing(p_principal uuid) returns jsonb
  language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.display_name) order by t.display_name)
    from agent_addresses a
    join principals t on t.id = any (a.hears)
   where a.workspace_id = app_workspace_id() and a.principal_id = p_principal
     and agent_address_hears(a.session_id, t.id)
$$;
revoke execute on function agent_address_hearing(uuid) from public;
grant execute on function agent_address_hearing(uuid) to onebrain_app;

-- Whether the caller is the person it counts as, or an agent of theirs. False for a team agent with a
-- person, which reads with keys of its own. plpgsql, as message_person().
create or replace function message_own() returns boolean
  language plpgsql stable set search_path = public, pg_temp as $$
begin
  return agent_own(message_person(), app_acts_as());
end $$;

-- What a team agent reads of a row of its person's as that person does: nothing that the person keeps
-- to their own agents, which is a row with that person as its audience (421-agent-talks.sql), and
-- while an access rule is on only what was judged since. Asked for a caller that message_own() is
-- false for, beside what a session of its own key sent or was handed.
--
-- Nor a row with somebody else as its audience: a message between its person's agent and another
-- person's session that turned private later is for that person, and for whoever sent it or was given
-- it (agent_session_hidden, 428-agent-summaries.sql). The team agent is neither, so it has of it what
-- any agent outside has. So a row is the agent's by this function only while its audience is the
-- workspace, which is every member, or it has none, as one from before talks had an audience: that one
-- reads as it did. `p_me`, message_person(), is not asked any more: one audience is left, and it stays
-- in the list for the callers in 421 and 422, which name it.
-- `p_since`: agent_rules_since(), null without a rule: then both sides are -infinity. With no times it
-- asks about the audience alone. No parameter twice, so the planner writes it into a policy too.
create or replace function agent_team_reads(p_audience uuid, p_checked_at timestamptz, p_me uuid,
                                            p_since timestamptz) returns boolean
  language sql stable as $$
  select coalesce(p_audience = app_workspace_id(), true)
     and coalesce(p_checked_at, '-infinity') >= coalesce(p_since, '-infinity')
$$;

-- Whether a team agent is told what a model wrote about a talk it reads: not what was written for its
-- person alone. Such a sentence names that person's jobs, a private one too, and rests on names that
-- rest on all that person reads (who.reader in packages/domain/src/messages/summaries.ts). The board
-- then shows the agent the first words of the talk, which it reads. The summary of a job of its own key
-- is its own: that one is written without any sentence of a talk that its person keeps to their own
-- agents (agent_team_reads, in jobSummary in summaries.ts).
create or replace function agent_team_told(p_audience uuid, p_people uuid[], p_me uuid) returns boolean
  language sql immutable as $$
  select not coalesce(p_audience = p_me and cardinality(p_people) = 1, false)
$$;

revoke execute on function agent_own(uuid, uuid, uuid, uuid), agent_own(uuid, uuid), message_own(),
  agent_team_reads(uuid, timestamptz, uuid, timestamptz), agent_team_told(uuid, uuid[], uuid) from public;
grant execute on function agent_own(uuid, uuid, uuid, uuid), agent_own(uuid, uuid),
  agent_team_reads(uuid, timestamptz, uuid, timestamptz), agent_team_told(uuid, uuid[], uuid)
  to onebrain_app, onebrain_worker;
grant execute on function message_own() to onebrain_app;

-- Whether agents of the workspace may message each other. The app roles may only read workspaces, so
-- this definer is the one way to set it, like set_agents_may_widen (345-memory-counts.sql).
-- lifecycle_check_admin (41-lifecycle.sql) refuses anyone but a person who is an admin of the
-- transaction's workspace. What waited for its check while they were off has its time from the moment
-- they are on again (agent_messages_at).
create or replace function set_agent_messages(p_workspace uuid, p_on boolean) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces
     set agent_messages_at = case when p_on and not agent_messages then now() else agent_messages_at end,
         agent_messages = coalesce(p_on, false)
   where id = p_workspace;
end $$;

revoke execute on function set_agent_messages(uuid, boolean) from public;
grant execute on function set_agent_messages(uuid, boolean) to onebrain_app;

select onebrain_deploy.row_security('agent_sessions');
select onebrain_deploy.row_security('agent_messages');
select onebrain_deploy.row_security('agent_files');
select onebrain_deploy.row_security('agent_overlaps');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on agent_sessions, agent_messages, agent_files, agent_overlaps
  from onebrain_app, onebrain_worker, onebrain_loop;

-- agent_sessions. A private or limited session shows only to its person's own agents (agent_own): not
-- to a team agent that counts as that person, but for one of its own key, or one its address names. A caller writes its own
-- sessions and nobody else's, another agent of the same person included. It makes no session of a fixed
-- address: `fixed` is no column it may update either, and 434-agent-addresses.sql alone writes it.
select onebrain_deploy.policy('agent_sessions', 'agent_sessions_app', $ddl$
create policy agent_sessions_app on agent_sessions for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (not (private or limited)
              or agent_own(person_id, principal_id, (select message_person()), (select app_acts_as()))
              or (fixed and not private and agent_address_hears(id, (select app_acts_as())))))
$ddl$);
select onebrain_deploy.policy('agent_sessions', 'agent_sessions_app_insert', $ddl$
create policy agent_sessions_app_insert on agent_sessions for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and principal_id = (select app_principal_id())
              and person_id = (select message_person())
              and not fixed)
$ddl$);
select onebrain_deploy.policy('agent_sessions', 'agent_sessions_app_update', $ddl$
create policy agent_sessions_app_update on agent_sessions for update to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and principal_id = (select app_principal_id())
         and person_id = (select message_person()))
  with check (workspace_id = (select app_workspace_id())
              and principal_id = (select app_principal_id())
              and person_id = (select message_person()))
$ddl$);
select onebrain_deploy.policy('agent_sessions', 'agent_sessions_worker', $ddl$
create policy agent_sessions_worker on agent_sessions for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);

-- DEV-36091: a session works under one of its own person. putSession gives it no other (orchestratorAt in
-- packages/domain/src/messages/sessions.ts), and who stands for an agent that ended is found by the way up
-- (readersOf in person.ts), so the database says it too: the policies above let a caller write any session of
-- the workspace there. A team agent's session has its person's id, as every session of that person. A
-- definer: a caller does not see a private session of somebody else. Rows from before stay as they are.
--
-- DEV-37456: asked after the row is written, not before. A statement that still ran when another person's
-- session committed took that one as its parent: before its row it saw no such session, and the foreign
-- key (agent_sessions_parent_fk), which is asked when the statement ends, found it. Now both are asked then,
-- the key first: triggers of one row run in the order of their names, and RI_ConstraintTrigger_... comes
-- before agent_sessions_.... Each asks with what is committed by then (in a transaction that keeps one
-- snapshot, both with that one), so a parent that the key finds is one this function reads. An upsert that
-- sets parent_id is a change of it. The cost is the one read of the parent's row, as before, at the end of
-- the statement, and nothing for a session without a parent.
create or replace function agent_sessions_parent_own() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from agent_sessions p
              where p.workspace_id = new.workspace_id and p.id = new.parent_id and p.person_id <> new.person_id) then
    raise exception 'a session works under a session of its own person' using errcode = 'OB403';
  end if;
  return new;
end $$;
revoke execute on function agent_sessions_parent_own() from public;
select onebrain_deploy.trigger('agent_sessions', 'agent_sessions_parent_own_insert', $ddl$
create trigger agent_sessions_parent_own_insert after insert on agent_sessions
  for each row when (new.parent_id is not null) execute function agent_sessions_parent_own()
$ddl$);
select onebrain_deploy.trigger('agent_sessions', 'agent_sessions_parent_own_update', $ddl$
create trigger agent_sessions_parent_own_update after update of parent_id on agent_sessions
  for each row when (new.parent_id is not null and new.parent_id is distinct from old.parent_id)
  execute function agent_sessions_parent_own()
$ddl$);
grant select, insert,
  update (branch, repo, task_enc, private, limited, state, last_sub, seen_at, ended_at, parent_id)
  on agent_sessions to onebrain_app;
grant select, delete on agent_sessions to onebrain_worker;

-- agent_messages. Who reads a message, and who may write one, is in 421-agent-talks.sql, since the
-- board reads them too. The sender writes it as checking or ready, and what a caller may change
-- afterwards is in the trigger below: a policy cannot compare a row with what it was.
select onebrain_deploy.policy('agent_messages', 'agent_messages_app_update', $ddl$
create policy agent_messages_app_update on agent_messages for update to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (select message_person()) in (from_person_id, to_person_id))
  with check (workspace_id = (select app_workspace_id())
              and (select message_person()) in (from_person_id, to_person_id)
              and state in ('ready', 'delivered'))
$ddl$);
select onebrain_deploy.policy('agent_messages', 'agent_messages_worker', $ddl$
create policy agent_messages_worker on agent_messages for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select, insert, update (state, delivered_at, answered_at) on agent_messages to onebrain_app;
grant select, insert, delete, update (state, ready_at, text_enc) on agent_messages
  to onebrain_worker;

-- A caller only ever says that a message arrived, or that its question was answered, and only the
-- receiver's person may. With any other change the sender would get past the access rules. Not a
-- definer, or current_user would always be the owner: the worker, which does the check, passes.
create or replace function agent_messages_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if old.to_person_id is distinct from message_person() then
      raise exception 'only the receiver changes a message' using errcode = 'OB403';
    end if;
    if new.state <> old.state and not (old.state = 'ready' and new.state = 'delivered') then
      raise exception 'a caller only marks a ready message as delivered' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_guard', $ddl$
create trigger agent_messages_guard before update on agent_messages
  for each row execute function agent_messages_guard()
$ddl$);

-- Tells the API that a session has a message to fetch: the workspace and the session whose line
-- takes it, which for a sub-agent is the one it runs in. A definer, so it never hangs on what the
-- one that writes may see of the receiver's row.
--
-- The session of a fixed address may have a wake webhook (DEV-34829): for that one alone it asks
-- agent_wake_ready (435-agent-webhooks.sql), in the statement it runs anyway and with the row that one
-- reads. For any other session that is one more column and a comparison.
create or replace function agent_messages_notify() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' or old.state <> 'ready' then
    perform pg_notify('agent_messages', s.workspace_id || ':' || s.root_id),
            case when s.fixed then agent_wake_ready(new, s.parent_id) end
       from agent_sessions s
      where s.workspace_id = new.workspace_id and s.id = new.to_id;
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_notify', $ddl$
create trigger agent_messages_notify after insert or update of state on agent_messages
  for each row when (new.state = 'ready') execute function agent_messages_notify()
$ddl$);
-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function agent_messages_guard(), agent_messages_notify() from public;

-- agent_files. A row holds a branch, so it shows where its session does (agent_sessions_app). The
-- subquery of the other two names the conditions of agent_sessions_app_update, as it runs under the
-- wider one for reading.
select onebrain_deploy.policy('agent_files', 'agent_files_app', $ddl$
create policy agent_files_app on agent_files for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from agent_sessions s where s.id = agent_files.session_id))
$ddl$);
select onebrain_deploy.policy('agent_files', 'agent_files_app_insert', $ddl$
create policy agent_files_app_insert on agent_files for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and exists (select 1 from agent_sessions s
                           where s.id = agent_files.session_id
                             and s.principal_id = (select app_principal_id())
                             and s.person_id = (select message_person())))
$ddl$);
select onebrain_deploy.policy('agent_files', 'agent_files_app_update', $ddl$
create policy agent_files_app_update on agent_files for update to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from agent_sessions s
                      where s.id = agent_files.session_id
                        and s.principal_id = (select app_principal_id())
                        and s.person_id = (select message_person())))
  with check (workspace_id = (select app_workspace_id())
              and exists (select 1 from agent_sessions s
                           where s.id = agent_files.session_id
                             and s.principal_id = (select app_principal_id())
                             and s.person_id = (select message_person())))
$ddl$);
select onebrain_deploy.policy('agent_files', 'agent_files_worker', $ddl$
create policy agent_files_worker on agent_files for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select, insert, update (at, branch) on agent_files to onebrain_app;
grant select, delete on agent_files to onebrain_worker;

-- agent_overlaps. Ids and a hash: which pairs were told already. A caller notes a pair of one of its
-- own sessions and one it sees, so none with somebody else's private one.
select onebrain_deploy.policy('agent_overlaps', 'agent_overlaps_app', $ddl$
create policy agent_overlaps_app on agent_overlaps for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_overlaps', 'agent_overlaps_app_insert', $ddl$
create policy agent_overlaps_app_insert on agent_overlaps for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and exists (select 1 from agent_sessions s
                           where s.id in (agent_overlaps.first_id, agent_overlaps.second_id)
                             and s.principal_id = (select app_principal_id())
                             and s.person_id = (select message_person()))
              and exists (select 1 from agent_sessions s where s.id = agent_overlaps.first_id)
              and exists (select 1 from agent_sessions s where s.id = agent_overlaps.second_id))
$ddl$);
select onebrain_deploy.policy('agent_overlaps', 'agent_overlaps_worker', $ddl$
create policy agent_overlaps_worker on agent_overlaps for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select, insert on agent_overlaps to onebrain_app;
grant select, delete on agent_overlaps to onebrain_worker;
