-- DEV-33588: whose jobs the board can be filtered by, those that a new access rule hides left out
-- inside of the index. Safe to run again.
select onebrain_deploy.index($ddl$
create index if not exists agent_jobs_person_idx on agent_jobs (workspace_id, person_id, access_checked_at)
$ddl$);
-- DEV-33778: a person's talks marked done, in the order they are shown.
select onebrain_deploy.index($ddl$
create index if not exists agent_talk_marks_done_idx on agent_talk_marks (workspace_id, person_id, done_at desc, talk_id desc)
 where done_at is not null
$ddl$);
-- When a talk was last written in, for a caller whose row in agent_talk_jobs cannot say it: that rests on a
-- message whose key they do not hold any more, or the caller is an agent with keys of its own. null: they may
-- read nothing in it. Not a definer: the policy on agent_messages says what they may read. plpgsql, as
-- it keeps its plan: inside of the board's statements this took longer to plan than to run.
create or replace function agent_talk_seen_at(p_talk uuid) returns timestamptz
  language plpgsql stable set search_path = public, pg_temp as $$
begin
  return (select max(m.created_at) from agent_messages m
           where m.workspace_id = app_workspace_id() and m.talk_id = p_talk and m.state in ('ready', 'delivered'));
end $$;
-- Whether a message of a talk that the caller may read is of an agent of this job. A definer, as the one below:
-- whoever keeps a message of a session that turned private sees nothing else of that one. plpgsql, as above: a
-- job's list of talks asks it three times, which was two thirds of the time to plan that.
-- DEV-37456: and only of a talk whose row the caller reads. Counted message by message alone, it said yes of
-- a talk that is closed to the caller: to a team agent by what its person sent, where the agent reads with
-- keys of its own, all of a talk or nothing, and to anybody by a message for everybody that stands in it
-- beside one with a key. The second question is the policy agent_talks_app (421-agent-talks.sql) for the
-- caller, as agent_word_open (422-agent-message-search.sql) has it too: a change to that one changes this
-- one in the same pull request. It is asked last, and only where the answer would be yes: a no reads what it
-- read. A yes reads the talk's row too, one page, and for a team agent what the policy of that row reads
-- (agent_talk_closed, every message of the talk).
create or replace function agent_talk_has_job(p_talk uuid, p_job uuid) returns boolean
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := message_person(); v_keys uuid[] := readable_access_keys(); v_since timestamptz := agent_rules_since();
begin
  if not exists (select 1 from agent_messages m join agent_sessions s on s.id in (m.from_id, m.to_id, m.about_id)
                  where m.workspace_id = app_workspace_id() and m.talk_id = p_talk and m.state in ('ready', 'delivered')
                    and coalesce(s.job_id, s.root_id) = p_job and agent_may_read(m, v_me, v_keys, v_since)) then
    return false;
  end if;
  return exists (select 1 from agent_talks k
                  where k.workspace_id = app_workspace_id() and k.id = p_talk
                    and ((k.audience_id = k.workspace_id and (k.access_keys is null or k.access_keys <@ v_keys)
                          and (v_since is null or k.access_checked_at >= v_since))
                         or (v_me = any (k.person_ids)
                             and (agent_own(v_me, app_acts_as())
                                  or ((coalesce(k.access_checked_at >= v_since, v_since is null)
                                       or k.job_ids && (select agent_key_jobs())
                                       or (k.text_hash is not null and k.pair_low is null))
                                      and not agent_talk_closed(k.id))))));
end $$;
-- The jobs of a talk that the caller may know of, in its order: those of the messages they may read. A definer,
-- as one can be of a private session, which they see nothing else of.
-- DEV-36091: for the person and their own agents (agent_own, 420-agent-messages.sql). A team agent counts as its
-- person and reads with keys of its own, all of a talk or nothing: what its person may read is not what it may,
-- so it is told of no job here. No route asks this for it (isWhole in packages/domain/src/messages/board-rows.ts).
create or replace function agent_talk_known_jobs(p_talk uuid) returns uuid[]
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := message_person(); v_keys uuid[] := readable_access_keys(); v_since timestamptz := agent_rules_since();
begin
  if not agent_own(v_me, app_acts_as()) then return '{}'::uuid[]; end if;
  return array(
    select j.id from agent_talks k cross join unnest(k.job_ids) with ordinality j (id, n)
     where k.workspace_id = app_workspace_id() and k.id = p_talk
       and exists (select 1 from agent_messages m join agent_sessions s on s.id in (m.from_id, m.to_id, m.about_id)
                    where m.talk_id = k.id and m.state in ('ready', 'delivered') and coalesce(s.job_id, s.root_id) = j.id
                      and agent_may_read(m, v_me, v_keys, v_since))
     order by j.n);
end $$;
-- What a job of the caller's person has, without the messages that they may not read: a rule can take one away
-- after it was counted. No row when they may read them all, as nearly always. The columns of agent_jobs count
-- every message, and the open_ ones are for everybody else. A definer: nobody counts what is hidden from them.
-- DEV-36091: no row for a team agent either, which is not that person (agent_own): the board never asks for it
-- (told in board-rows.ts), and by the database alone it counted what its person reads.
-- `is not distinct from`, which no index is read by: a workspace is never null, so it is `=`. For the plan it keeps
-- Postgres takes one of average size, and read all of a large one by its index, for each job of the first screen.
create or replace function agent_job_seen(p_job uuid)
  returns table (messages integer, notes integer, last_at timestamptz, last_note_at timestamptz)
  language plpgsql stable security definer rows 1 set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id(); v_me uuid := message_person(); v_keys uuid[] := readable_access_keys();
  v_since timestamptz := agent_rules_since(); v_hidden integer; v_notes integer; v_last timestamptz; v_note timestamptz; t record;
begin
  if not agent_own(v_me, app_acts_as()) then return; end if;
  -- Only in a talk with a key that they do not hold.
  select count(*), count(*) filter (where h.talk_id is null) into v_hidden, v_notes
    from (select m.* from agent_messages m where m.job_id = p_job and m.talk_id is null and m.access_keys is not null
          union all
          select m.* from agent_talk_jobs l join agent_talks k on k.id = l.talk_id join agent_messages m on m.talk_id = k.id
           where l.workspace_id = v_ws and l.job_id = p_job and l.shut and not k.access_keys <@ v_keys
             and exists (select 1 from agent_sessions s
                          where s.id in (m.from_id, m.to_id, m.about_id) and coalesce(s.job_id, s.root_id) = p_job)) h
   where h.workspace_id is not distinct from v_ws and h.state in ('ready', 'delivered') and not agent_may_read(h, v_me, v_keys, v_since);
  if v_hidden = 0 then return; end if;
  select max(m.created_at) into v_note from agent_messages m
   where m.workspace_id is not distinct from v_ws and m.job_id = p_job and m.talk_id is null and m.state in ('ready', 'delivered')
     and agent_may_read(m, v_me, v_keys, v_since);
  v_last := v_note;
  -- The newest talks alone: one that ended before the last message found has none that is newer.
  for t in select l.talk_id, l.last_at from agent_talk_jobs l
            where l.workspace_id = v_ws and l.job_id = p_job order by l.last_at desc, l.talk_id desc loop
    exit when t.last_at <= v_last;
    v_last := greatest(v_last, (
      select max(m.created_at) from agent_messages m
       where m.talk_id = t.talk_id and m.state in ('ready', 'delivered') and agent_may_read(m, v_me, v_keys, v_since)
         and exists (select 1 from agent_sessions s
                      where s.id in (m.from_id, m.to_id, m.about_id) and coalesce(s.job_id, s.root_id) = p_job)));
  end loop;
  return query select j.messages - v_hidden, j.notes - v_notes, v_last, v_note
    from agent_jobs j where j.workspace_id is not distinct from v_ws and j.id = p_job and j.person_id = v_me;
end $$;
revoke execute on function agent_talk_seen_at(uuid), agent_talk_has_job(uuid, uuid), agent_talk_known_jobs(uuid), agent_job_seen(uuid) from public;
grant execute on function agent_talk_seen_at(uuid), agent_talk_has_job(uuid, uuid), agent_talk_known_jobs(uuid), agent_job_seen(uuid) to onebrain_app;
