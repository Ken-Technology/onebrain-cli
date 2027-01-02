-- DEV-33773: what an access rule does to a message between agents. The database decides what matters,
-- not the caller: a rule can be switched on between the API's question and its insert. Safe to run again.

-- Whose access a session reads with, as app.acts_as of its key says it: its person, or for an agent of
-- the workspace that agent itself. One Brain's permissions hold for such a team agent as they do for
-- its memories (390-agent-person.sql), so a message to it is checked against its own keys, and its
-- person's keys do not open one for it. A definer: the worker reads no principals.
create or replace function agent_session_reader(p_session uuid) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(p.owner_principal_id, p.id)
    from agent_sessions s join principals p on p.id = s.principal_id
   where s.id = p_session and s.workspace_id = app_workspace_id()
$$;

-- With an active rule a message to another person waits as `checking` until the worker judged it, and
-- until it is judged only its sender's person holds its key. So does one to a team agent from anybody
-- but itself, an agent of its own person and that person on the message board included: they do not hold
-- the same keys. One that the API sent as `checking` gets the key also when the rule went meanwhile: by
-- it the worker finds a message whose job was lost. It has no audience until it is delivered, also when
-- its writer named one: a person answers a talk that is there already (429-agent-person-answer.sql).
-- A notice is One Brain's own words and does not wait: a definer writes it (426, 430), and whoever it is
-- for holds its key. It can name the task of an agent of theirs, so the board's check judges it before
-- anybody else reads it. Not a definer, or current_user would always be the owner: what the worker
-- writes stays.
create or replace function agent_messages_access() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  v_reader uuid;
begin
  if current_user = 'onebrain_worker' then return new; end if;
  if new.kind = 'notice' then
    -- The definers have a workspace. The owner of the tables may write a row by hand with none.
    if coalesce(current_setting('app.workspace_id', true), '') <> '' then
      if access_rules_active() then
        new.access_checked_at := null;
        new.access_keys := array[coalesce(agent_session_reader(new.to_id), new.to_person_id)];
      end if;
    end if;
  elsif current_user = 'onebrain_app' then
    new.access_checked_at := null;
    new.access_keys := null;
    if new.state = 'checking' or access_rules_active() then
      new.access_keys := array[new.from_person_id];
      if new.to_person_id <> new.from_person_id then
        new.state := 'checking';
      else
        v_reader := agent_session_reader(new.to_id);
        if v_reader <> new.to_person_id
           and (new.from_id is null or v_reader is distinct from agent_session_reader(new.from_id)) then
          new.state := 'checking';
        end if;
      end if;
      if new.state = 'checking' then
        new.ready_at := null;
        new.audience_id := null;
      end if;
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_access', $ddl$
create trigger agent_messages_access before insert on agent_messages
  for each row execute function agent_messages_access()
$ddl$);

-- DEV-34665: a rule covers message `m` now. What a model wrote about a job stays with the job's own reader when
-- everybody else loses it (hide_agent_names, 428-agent-summaries.sql), its name too, and it can rest on any
-- message of the job's notes and talks: a talk's sentence rests on all of the talk. So for each job that holds `m`
-- and that somebody else wrote it for, what was written goes, and is written anew from what its reader still
-- reads (jobSummary in packages/domain/src/messages/summaries.ts). The same line as there:
-- - a job of a person keeps what that person sent, and is told nothing of a talk in which a text of somebody
--   else's has a key, whoever holds that key (agent_talks_in, 428);
-- - a job that a team agent started keeps what its own key sent, and what has only keys the agent holds.
-- `p_was`: the keys `m` had until now. With any, a job of another person was told nothing of a talk with `m` in it
-- since it got them, so nothing in it rests on `m`: what was written since stays when a second rule covers `m` too,
-- or the same one in other words. That holds for a job that is read with its person's access alone. A team agent
-- that held every key `m` had went on reading it, and its job was told of it (teamReads in summaries.ts), so a job
-- that a team agent started is judged by the keys of now with every verdict (DEV-35522): where the agent holds
-- them all its name stays, and else it goes, also one that was written since the first keys and rests on nothing
-- of `m`. That one costs a call of the model more, and which it is nobody can say from the keys the agent holds
-- now: a rule that is gone opens to everybody, and the people a rule admits change.
-- This is the one place, with every verdict: the first one on a message from before a rule, and one on a message
-- nobody could tell about before, which comes when its job is settled long ago. Its caller holds the lock of the
-- workspace's log.
create or replace function drop_agent_names(m agent_messages, p_was uuid[]) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_jobs uuid[];
begin
  -- Every job this verdict touches, in the order of their ids, as a send locks them: the ones that are counted
  -- right after this too (agent_messages_judged), so no job is locked behind one with a later id.
  perform 1 from agent_jobs j
   where j.workspace_id = m.workspace_id
     and j.id in (select m.job_id
                  union all
                  select l.job_id from agent_talk_jobs l where l.workspace_id = m.workspace_id and l.talk_id = m.talk_id
                  union all
                  select coalesce(s.job_id, s.root_id) from agent_sessions s
                   where s.workspace_id = m.workspace_id and s.id in (m.from_id, m.to_id, m.about_id))
   order by j.id for no key update;
  v_jobs := array(
    select j.id
      from agent_jobs j join agent_sessions s on s.id = j.id left join principals p on p.id = s.principal_id
     where j.workspace_id = m.workspace_id
       and j.id in (select m.job_id where m.talk_id is null
                    union all
                    select l.job_id from agent_talk_jobs l where l.workspace_id = m.workspace_id and l.talk_id = m.talk_id)
       -- One with nothing written yet too, while it is due: a model may be writing its first name just now.
       and (num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0 or j.unsummarized > 0)
       and (p_was is null or m.talk_id is null or m.from_person_id = j.person_id
            or coalesce(p.owner_principal_id, p.id, j.person_id) <> j.person_id)
       -- Whose access the job is read with: its person's, or a team agent's own (agent_session_reader).
       and case when coalesce(p.owner_principal_id, p.id, j.person_id) = j.person_id then m.from_person_id <> j.person_id
                else not ((m.from_person_id = j.person_id
                           and exists (select 1 from agent_sessions o where o.id = m.from_id and o.principal_id = s.principal_id))
                          or m.access_keys <@ agent_person_keys(m.workspace_id, p.id)) end);
  if cardinality(v_jobs) = 0 then return; end if;
  -- Long ago: neither told, nor as a model read it that writes just now, and due at once.
  update agent_jobs j
     set label_enc = null, title_enc = null, now_enc = null, summary_enc = null,
         summarized_at = now() - interval '1000 years', unsummarized = greatest(j.unsummarized, 1), tries = 0
   where j.workspace_id = m.workspace_id and j.id = any (v_jobs);
  delete from agent_message_words w where w.workspace_id = m.workspace_id and w.id = any (v_jobs) and w.finds = 'job';
end $$;
revoke execute on function drop_agent_names(agent_messages, uuid[]) from public;

-- A message that was counted before it was judged (one to its own person's agent) brings the rest along:
-- its words, its talk, and what everybody may read of its jobs. One that waited as `checking` has no
-- audience until its delivery, and count_agent_message does all this for it. A definer, as nobody else
-- writes talks and jobs. With no rule nothing is judged, so a send pays nothing for this.
create or replace function agent_messages_judged() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := new.workspace_id;
  -- agent_rules_since(), for the row's own workspace: whoever writes a row may have set none.
  v_since timestamptz := (select max(r.activated_at) from access_rules r where r.workspace_id = v_ws and r.state = 'active');
  v_was boolean := old.audience_id = v_ws and old.access_keys is null and coalesce(old.access_checked_at >= v_since, v_since is null);
  v_is boolean := new.audience_id = v_ws and new.access_keys is null and coalesce(new.access_checked_at >= v_since, v_since is null);
  v_keys uuid[]; v_checked timestamptz; v_job uuid;
begin
  -- First the lock count_agent_message holds before it touches a talk, or a check and a send could wait
  -- for each other in a ring.
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  update agent_message_words set access_keys = new.access_keys, access_checked_at = new.access_checked_at
   where id = new.id;
  if new.talk_id is not null then
    select (select array_agg(distinct key) from agent_messages k cross join unnest(k.access_keys) key
             where k.talk_id = new.talk_id and k.workspace_id = v_ws and k.state in ('ready', 'delivered')),
           case when bool_and(m.access_checked_at is not null) then min(m.access_checked_at) end
      into v_keys, v_checked
      from agent_messages m
     where m.talk_id = new.talk_id and m.workspace_id = v_ws and m.state in ('ready', 'delivered');
    update agent_talks set access_keys = v_keys, access_checked_at = v_checked
     where id = new.talk_id and (access_keys, access_checked_at) is distinct from (v_keys, v_checked);
    -- What each of its people knows of it follows by the trigger agent_talks_jobs_more, and by this where the
    -- talk stays as it was: another message in it has the same key, or was checked before this one.
    if not found then
      perform settle_agent_talk_jobs(k) from agent_talks k where k.id = new.talk_id;
    end if;
    -- The words of its summary, when it has one.
    update agent_message_words set access_keys = v_keys, access_checked_at = v_checked where id = new.talk_id;
  end if;
  if new.access_keys is not null and new.access_keys is distinct from old.access_keys then
    perform drop_agent_names(new, old.access_keys);
  end if;
  if v_is <> v_was then
    -- In the order of their ids, as the count takes them. A job from before the newest rule stays hidden
    -- as a whole, so what it shows is not counted here either.
    for v_job in select distinct coalesce(s.job_id, s.root_id) from agent_sessions s
                  where s.workspace_id = v_ws and s.id in (new.from_id, new.to_id, new.about_id) order by 1 loop
      update agent_jobs j set
        open_messages = greatest(j.open_messages + v_is::int - v_was::int, 0),
        open_notes = greatest(j.open_notes + case when new.talk_id is null then v_is::int - v_was::int else 0 end, 0),
        open_last_at = greatest(j.open_last_at, case when v_is then new.created_at end),
        open_last_note_at = greatest(j.open_last_note_at, case when v_is and new.talk_id is null then new.created_at end)
       where j.id = v_job and (v_since is null or j.access_checked_at >= v_since);
    end loop;
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_judged', $ddl$
create trigger agent_messages_judged after update of access_keys, access_checked_at on agent_messages
  for each row when (old.audience_id is not null and new.state in ('ready', 'delivered')
                     and (new.access_keys is distinct from old.access_keys
                          or new.access_checked_at is distinct from old.access_checked_at))
  execute function agent_messages_judged()
$ddl$);

-- What the worker still has to judge: `checking`, or delivered or refused with nobody asked yet.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_unchecked_idx on agent_messages (workspace_id, created_at)
  where access_keys is not null and access_checked_at is null and text_enc is not null
$ddl$);
-- Those that somebody waits for. In the index above they stand behind every other one of the
-- workspace, and with the loop off nobody ever judges those.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_checking_idx on agent_messages (workspace_id, created_at)
  where state = 'checking'
$ddl$);

-- The workspaces with something to judge. Crosses workspaces, so a definer that does this one thing, as
-- purge_deleted_workspaces (100-purge-deleted.sql). Ids only. One look into the index for a workspace,
-- not a `distinct` over it, which reads all that waits. Where agent messages are off, what waits goes on
-- waiting, and no message is looked at.
create or replace function message_checks_waiting() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id
    from workspaces w
   where w.agent_messages
     and exists (select 1 from agent_messages m
                  where m.workspace_id = w.id
                    and m.access_keys is not null and m.access_checked_at is null and m.text_enc is not null
                 offset 0) -- as in message_expire_workspaces (427): a join would read the messages first
   order by 1
$$;

-- An answer that waited marks its question when it is let through, and not before: until then the
-- asker's side reads nothing of it.
grant update (answered_at) on agent_messages to onebrain_worker;

revoke execute on function agent_messages_access(), agent_messages_judged(), message_checks_waiting(),
  agent_session_reader(uuid) from public;
grant execute on function message_checks_waiting() to onebrain_worker;
grant execute on function agent_session_reader(uuid) to onebrain_app, onebrain_worker;
