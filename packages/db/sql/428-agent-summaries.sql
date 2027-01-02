-- DEV-33588: what the summaries of the message board need from the database. Safe to run again.
-- They are written by packages/domain/src/messages/summaries.ts.
--
-- BEFORE THE DEPLOY, only where agent_jobs or agent_sessions has over 100,000 rows (select relname, reltuples
-- from pg_class where relname in ('agent_jobs', 'agent_sessions')): onebrain_deploy.index refuses to build an
-- index on a table of that size, and the deploy stops at the first one and names its statement, with nothing
-- of this folder applied. So run those of that table first, with the admin connection (deploy/README.md,
-- section 16's `pg`), each outside a transaction and not during a backup, then deploy (DEV-36092). On a
-- smaller table the deploy builds them itself.
--   create index concurrently if not exists agent_jobs_timely_idx on agent_jobs
--     (workspace_id, (case when summarized_at is null then '-infinity'::timestamptz else summarized_at end))
--     where unsummarized > 0;
--   create index concurrently if not exists agent_jobs_old_idx on agent_jobs
--     (workspace_id, (case when written_at is null then '-infinity'::timestamptz else summarized_at end), id)
--     where not summary_open and num_nonnulls(label_enc, title_enc, now_enc, summary_enc) > 0;
--   create index concurrently if not exists agent_sessions_ended_idx on agent_sessions
--     (workspace_id, (case when ended_at is null then seen_at else ended_at end))
--     where id = root_id and state = 'ended';
-- Then each answers true, whatever the command said (one that is false: drop index concurrently <name>; and
-- build it again):
--   select c.relname, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid
--    where c.relname in ('agent_jobs_timely_idx', 'agent_jobs_old_idx', 'agent_sessions_ended_idx');
-- packages/domain/test/messages/summaries-due.test.ts holds that these are the statements of the file.

-- The open questions nobody was told of yet. The job reads them every minute.
select onebrain_deploy.index($ddl$
create index if not exists agent_talks_unanswered_idx on agent_talks (workspace_id, asked_at)
  where asked_at is not null and state <> 'needs'
$ddl$);

-- Since when session `s`, which runs in session `r`, has ended, null while it has not: hasEnded in
-- packages/domain/src/messages/ended.ts, with the time. The session of a fixed address
-- (434-agent-addresses.sql) ends only when it is said to: nobody has to see it.
create or replace function agent_ended_at(s agent_sessions, r agent_sessions) returns timestamptz
  language sql stable as $$
  select case when s.state = 'ended' then coalesce(s.ended_at, s.seen_at)
              when r.state = 'ended' then coalesce(r.ended_at, r.seen_at)
              when r.fixed then null
              when greatest(s.seen_at, r.seen_at) < now() - gone.after then greatest(s.seen_at, r.seen_at) + gone.after end
    from (select case when r.harness = 'other' then interval '1 day' else interval '11 minutes' end as after) gone
$$;

-- A TALK IS BETWEEN AGENTS AND NEEDS NO PERSON, EVER (AMEM-171, 30 December 2026). What has to come to
-- a person is a question their own agent asks them, and no talk. A question nobody answers goes three ways here,
-- in the job of every minute (tellOverdue in packages/domain/src/messages/overdue.ts): after 30 minutes the agent
-- that was asked is called once more (`nudge`). When it has not answered 30 minutes later, or is not there, the
-- question goes on to another agent on the same work, once, and when there is none whoever asked hears that no
-- answer comes and decides (`move`).
--
-- The three functions of before stay for a server of before, while a new one starts: the first two never name
-- anything, and the third has every talk that still stands under what needs a person taken off.
create or replace function agent_unanswered(p_talk uuid) returns table (id uuid, person_id uuid, text_enc bytea)
  language sql stable as $$
  select null::uuid, null::uuid, null::bytea where false
$$;
create or replace function agent_unheard(p_workspace uuid, p_limit integer)
  returns table (id uuid, asker_id uuid, person_id uuid, job_id uuid, address text)
  language sql stable as $$
  select null::uuid, null::uuid, null::uuid, null::uuid, null::text where false
$$;
create or replace function agent_talk_let_go(k agent_talks) returns boolean
  language sql stable as $$
  select k.state = 'needs'
$$;

-- The questions without an answer for 30 minutes whose asker still runs, and what is due for each, up to
-- `p_limit`, the oldest first. A nudge and the word that no answer comes are notices that reply to the question, one
-- to the agent that was asked and one to whoever asked. That an agent ended is told at once and by itself (about_id,
-- 430), and its question goes on all the same, without a nudge. Somebody else's agent is always nudged first, so
-- the time tells nobody that it ended, which its asker may not be allowed to know (agent_ended_asked in 430).
-- Not a question that a person decided, not one in a talk that has been silent for three hours, and not one that a
-- pool still brings to a member (438).
create or replace function agent_overdue(p_workspace uuid, p_limit integer) returns table (id uuid, step text)
  language sql stable as $$
  select m.id, case when nudged.at is null and (agent_ended_at(s, r) is null or m.from_person_id <> m.to_person_id)
                   then 'nudge' else 'move' end
    -- In two parts, as each has its index.
    from (select t.id, t.last_at, t.decided_at from agent_talks t
           where t.workspace_id = p_workspace and t.asked_at is not null and t.state <> 'needs'
          union all
          select t.id, t.last_at, t.decided_at from agent_talks t
           where t.workspace_id = p_workspace and t.asked_at is not null and t.state = 'needs') k
         join agent_messages m on m.talk_id = k.id
         join agent_sessions s on s.id = m.to_id join agent_sessions r on r.id = s.root_id
         join agent_sessions a on a.id = m.from_id join agent_sessions b on b.id = a.root_id
         cross join lateral (select max(n.created_at) as at from agent_messages n
                              where n.reply_to = m.id and n.kind = 'notice' and n.to_id = m.to_id) nudged
   where k.last_at > now() - interval '3 hours'
     and m.kind = 'question' and m.answered_at is null and m.state in ('ready', 'delivered')
     and m.text_enc is not null
     and m.created_at <= now() - interval '30 minutes' and m.created_at > coalesce(k.decided_at, '-infinity')
     and (nudged.at is null or nudged.at <= now() - interval '30 minutes')
     and agent_ended_at(a, b) is null
     and not exists (select 1 from agent_pool_tasks p where p.message_id = m.id and p.state = 'move')
     and not exists (select 1 from agent_messages n
                      where n.reply_to = m.id and n.kind = 'notice' and n.to_id = m.from_id and n.about_id is null)
   order by m.created_at, m.id limit p_limit
$$;

-- A talk is due when it was quiet for 2 minutes, later after a bad answer. With 3 of them it was given up
-- until its next message, which starts anew.
create or replace function agent_talk_due(k agent_talks) returns boolean
  language sql stable as $$
  select k.unsummarized > 0 and k.last_at <= now() - interval '2 minutes' * (1 << (k.tries % 3))
$$;

-- A job is due at its start, then every 30 minutes, and once when its top session `s` has ended: what that
-- one's helpers and the sessions it started go on to write waits its 30 minutes again.
create or replace function agent_job_due(j agent_jobs, s agent_sessions) returns boolean
  language sql stable as $$
  select j.unsummarized > 0
     and (j.summarized_at is null or j.summarized_at <= now() - interval '30 minutes'
          or (j.tries = 0 and j.last_at <= now() - interval '2 minutes' and j.summarized_at < agent_ended_at(s, s)))
$$;

-- DEV-36092: WHERE THE MINUTE LOOKS FOR A JOB THAT IS DUE. A job with something new in it waits its half
-- hour, and a new rule makes every old job of a team agent wait so at once (renew_agent_job_words below):
-- 20,000 in one workspace, none of them due. Asked of each, with its session, agent_job_due cost the look
-- 43,019 pages a minute for that half hour, and the pick 60,728. So whoever asks a workspace for its due
-- jobs reads only where one can be, in two parts that together are all of agent_job_due:
-- 1. by its time (agent_jobs_timely): never summarized, or half an hour ago. The first rows of
--    agent_jobs_timely_idx, and none when the oldest time of a waiting job is newer.
-- 2. by its end: the third way of agent_job_due wants a top session that ended since the summary. A
--    summary older than half an hour is in 1, so that session ended in the last half hour
--    (agent_jobs_ended), and such sessions are few, however many jobs wait.
-- Both only say where to look. agent_job_due stays the one place that says when a job is due, and both
-- callers ask it of each job they found (message_summaries_waiting below, dueSummaries in summaries.ts).
--
-- Each time is written as a `case`, never as a coalesce: behind the row policy of the worker's role
-- Postgres takes a condition for the index only when nothing in it could tell of a row, and it does not
-- know that of a coalesce. And each look reads the first rows in the order of its index, or between two
-- times: how many rows are below one time Postgres can only guess, a third of all before the table is
-- analyzed, and then it reads the whole table (433-agent-older-messages.sql, INDEX DESIGN).
select onebrain_deploy.index($ddl$
create index if not exists agent_jobs_timely_idx on agent_jobs
  (workspace_id, (case when summarized_at is null then '-infinity'::timestamptz else summarized_at end))
  where unsummarized > 0
$ddl$);
-- The top sessions that have ended, by when: agent_sessions_live_idx (424-agent-find.sql) has those that
-- have not, by when they were seen.
select onebrain_deploy.index($ddl$
create index if not exists agent_sessions_ended_idx on agent_sessions
  (workspace_id, (case when ended_at is null then seen_at else ended_at end))
  where id = root_id and state = 'ended'
$ddl$);
-- The first `p_limit` jobs of a workspace that are due by their time, the one that waits longest first:
-- the first two ways of agent_job_due.
create or replace function agent_jobs_timely(p_workspace uuid, p_limit integer) returns setof uuid
  language sql stable as $$
  select j.id from agent_jobs j
   where j.workspace_id = p_workspace and j.unsummarized > 0
     and (case when j.summarized_at is null then '-infinity'::timestamptz else j.summarized_at end) <= now() - interval '30 minutes'
   order by (case when j.summarized_at is null then '-infinity'::timestamptz else j.summarized_at end) limit p_limit
$$;
-- The top sessions of a workspace for which agent_ended_at answers a time in the last half hour, and some
-- more: each of its ways with the words of its index. One that said it ended, one that was last seen 11
-- minutes before that, and one of another client that was last seen a day before that. No time is later
-- than now but by the moment between two transactions, so "before tomorrow" leaves none out, and gives
-- the first look its two times. A job's top session runs in itself (putSession): id = root_id.
create or replace function agent_jobs_ended(p_workspace uuid) returns setof uuid
  language sql stable as $$
  select s.id from agent_sessions s
   where s.workspace_id = p_workspace and s.id = s.root_id and s.state = 'ended'
     and (case when s.ended_at is null then s.seen_at else s.ended_at end) > now() - interval '30 minutes'
     and (case when s.ended_at is null then s.seen_at else s.ended_at end) < now() + interval '1 day'
  union all
  select s.id from agent_sessions s
   where s.workspace_id = p_workspace and s.id = s.root_id and s.state <> 'ended'
     and s.seen_at > now() - interval '41 minutes' and s.seen_at < now() - interval '11 minutes'
  union all
  select s.id from agent_sessions s
   where s.workspace_id = p_workspace and s.id = s.root_id and s.state <> 'ended'
     and s.seen_at > now() - interval '1 day 30 minutes' and s.seen_at < now() - interval '1 day'
$$;

-- DEV-34938: TWO TIMES of a job. `summarized_at` says when it is due again (agent_job_due above), and is what
-- a write compares (jobSummary in summaries.ts): it moves without a word being written, after a bad answer
-- of the model, when a session beside the job turns private, when a message of it is judged. `written_at`
-- says when label, title, now and summary were written, by the rules of that moment, and nothing else
-- sets it: their write alone. It is null once all four are taken away, and long ago (hide_agent_names)
-- once they are closed to everybody but the job's person and that person's own agents.
--
-- A team agent reads what was written about a job of its own key (agent_jobs_app, 421), which rests on
-- what that key could read when it was written. Whether it is told those words rests on the time they
-- were written at alone, and agent_job_told is the one place that says so: while a rule is on only what
-- was written since the newest one, and never what was closed. `told` in board-rows.ts, agent_word_open
-- (422) and jobSummary ask it with the row of the job, and no caller compares the times on its own.
--
-- WITH NO RULE ON every word is told, one that was closed too (DEV-35522). Words are closed only while
-- a rule is on (hide_agent_names), and when that rule is removed nothing is left that they were closed
-- for: a job whose session turned private with no rule on was never closed either. So without a rule
-- nothing is different for anybody from before there was this time, and the next write of such a job
-- keeps its name, for its person too (`same` in jobSummary). The next rule closes them again: their
-- time is from long before it.
--
-- WORDS WITHOUT A TIME are from before the column was there. The deploy that added it gives each such
-- row the time the job was due by, which said the same until then (JOB_WRITTEN_AT in src/migrate.ts),
-- but that fill gives up when a request holds a row too long, and only the next deploy runs it again.
-- So a row it has not reached is told by the time it would get, agent_job_words_at (DEV-35522): a fill
-- that stopped half way changes nothing for anybody. A job with nothing written about it has no time,
-- and nothing to tell.
--
-- The time alone first. `p_rules`: agent_rules_since(). Each parameter once, so the planner writes it
-- into the statement that asks. No time is one time long ago: later than the time of what was closed,
-- and earlier than every rule, also than one that was given the year 2000, which this file takes for
-- long ago elsewhere and the bench gives its rules (scripts/messages/board-bench.sql). And no rule is
-- earlier than every time. The API of before this deploy asks with the column, as long as it runs.
create or replace function agent_job_told(p_written_at timestamptz, p_rules timestamptz) returns boolean
  language sql immutable as $$
  select coalesce(p_written_at, timestamptz '1999-01-01') >= coalesce(p_rules, '-infinity')
$$;
drop function if exists agent_job_again(timestamptz, timestamptz);

-- The time the words of job `j` were written at, for a statement that moves the time it is due by and
-- writes no word, and for agent_job_told. The column is new (migration 0059), and a row from before it
-- has no time of its own until the deploy gave it one: the time it was due by, which is what said the
-- same until then (JOB_WRITTEN_AT in src/migrate.ts, after these files, with this same expression). In
-- the moments between, such a statement keeps that time for the words here, so the deploy never takes
-- the moved one for it. Not one from before 1999: that was a time of words that were closed, which a
-- team agent was told without a rule all the same, and under none. The oldest time that agent_job_told
-- takes for one that is not closed says exactly that.
create or replace function agent_job_words_at(j agent_jobs) returns timestamptz
  language sql stable as $$
  select coalesce(j.written_at, case when num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
                                     then greatest(j.summarized_at, timestamptz '1999-01-01') end)
$$;

-- What every caller asks: whether a team agent is told the words of job `j` of its own key.
create or replace function agent_job_told(j agent_jobs, p_rules timestamptz) returns boolean
  language sql stable as $$
  select agent_job_told(agent_job_words_at(j), p_rules)
$$;

-- The workspaces the job visits: messages are on, their key opens them, and something is due now. `asks`:
-- somebody has to be told of a question. `due`: a summary, where the loop is on: of a job by its time or
-- by its end, the two places where one can be due (agent_jobs_timely above). A definer, as the worker
-- sees no workspace until it names one. Ids only.
create or replace function message_summaries_waiting() returns table (id uuid, asks boolean, due boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select w.id, now_is.asks, now_is.due
    from workspaces w cross join lateral (
      select exists (select 1 from agent_overdue(w.id, 1))
             or exists (select 1 from agent_talks k
                         where k.workspace_id = w.id and k.state = 'needs' and agent_talk_let_go(k)) as asks,
             exists (select 1 from loop_settings l where l.workspace_id = w.id and l.enabled)
             and (exists (select 1 from agent_talks k
                           where k.workspace_id = w.id and k.unsummarized > 0 and agent_talk_due(k))
                  or exists (select 1 from agent_jobs_timely(w.id, 1))
                  or exists (select 1 from agent_jobs_ended(w.id) e (id)
                                    join agent_jobs j on j.id = e.id join agent_sessions s on s.id = j.id
                              where j.workspace_id = w.id and j.unsummarized > 0 and agent_job_due(j, s))) as due) now_is
   where w.agent_messages and w.delete_requested_at is null
     and exists (select 1 from workspace_keys k where k.workspace_id = w.id and k.state = 'active')
     and (now_is.asks or now_is.due)
$$;

-- The newest 30 talks a job is in, by the rows that agent_talks_jobs keeps in this order (421-agent-talks.sql):
-- of those the ones every member may read, or the ones its own person may, whatever becomes of the access
-- rules: none with a text of somebody else's that a rule covers, or that nobody judged yet. A job's summary
-- has no keys, so what it once told that person they would go on reading.
create or replace function agent_talks_in(p_job uuid, p_open boolean) returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select k.id from agent_talk_jobs l join agent_talks k on k.id = l.talk_id cross join (select agent_rules_since() as since) rules
   where l.workspace_id = app_workspace_id() and l.job_id = p_job
     and case when p_open then k.audience_id = k.workspace_id and k.access_keys is null
                               and coalesce(k.access_checked_at >= rules.since, rules.since is null)
              else k.access_keys is null or not exists (
                select 1 from agent_messages m
                 where m.talk_id = k.id and m.state in ('ready', 'delivered') and m.access_keys is not null
                   and m.from_person_id <> l.person_id) end
   order by l.last_at desc, l.talk_id desc limit 30
$$;

-- A person took a talk off their list that needed them: somebody else may be next. With a question of
-- another person open, one that still has its words, it goes back to the ones nobody was told of
-- (agent_unanswered). For a claimed
-- approval or a disagreement a model looks once more, when others than that person got messages in it.
create or replace function agent_talk_done() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.done_at is not distinct from old.done_at then return null; end if;
  update agent_talks k
     set state = case when k.needs_why = 'unanswered' then 'open' else k.state end,
         state_at = case when k.needs_why = 'unanswered' then now() else k.state_at end,
         unsummarized = k.unsummarized + (k.needs_why <> 'unanswered')::int
   where k.id = new.talk_id and k.workspace_id = new.workspace_id
     and k.state = 'needs' and k.needs_person_id = new.person_id
     and exists (select 1 from agent_messages m
                  where m.talk_id = k.id and m.state in ('ready', 'delivered') and m.kind <> 'notice'
                    and case when k.needs_why = 'unanswered'
                             then m.kind = 'question' and m.answered_at is null and m.text_enc is not null
                                  and m.created_at > coalesce(k.decided_at, '-infinity')
                                  and m.from_person_id <> new.person_id
                             else m.to_person_id <> new.person_id end);
  return null;
end $$;
select onebrain_deploy.trigger('agent_talk_marks', 'agent_talk_marks_done', $ddl$
create trigger agent_talk_marks_done after insert or update of done_at on agent_talk_marks
  for each row when (new.done_at is not null) execute function agent_talk_done()
$ddl$);

-- NAMES. A talk's sentence names its jobs, by their label or the first words of their task, and a job's
-- summary tells the sentences of its talks. So what a model wrote can rest on something outside of the
-- row it stands in, which a new access rule or a private folder hides later. Three things follow:
-- 1. agent_talk_tells says whether a reader may read what was written about a talk. Whoever shows a title,
--    detail, question or its options, or finds a talk by them, asks it. agent_talk_told is the part of it
--    that rests on names alone.
-- 2. hide_agent_names closes one job's name wherever it was used. A session that turns private does it
--    in the same transaction (agent_session_hidden).
-- 3. After a new rule everything from before it counts as closed until the job that judges the old
--    messages called settleBoardNames (summaries.ts), which uses the last two functions here.

-- `p_reader`: null for more than one. A person who is alone in a talk reads names of their own jobs. With
-- no summarized_at no model wrote anything yet: a question that stands there is a message's own.
-- `p_rules`: agent_rules_since(). Whoever goes through many talks gives it as (select agent_rules_since()):
-- then Postgres reads the rules once, and not for each talk again.
create or replace function agent_talk_told(p_reader uuid, p_people uuid[], p_summarized_at timestamptz, p_rules timestamptz)
  returns boolean language sql stable as $$
  select p_people = array[p_reader] or p_summarized_at is null
      or p_summarized_at >= coalesce(p_rules, timestamptz '2000-01-01')
$$;
create or replace function agent_talk_told(p_reader uuid, p_people uuid[], p_summarized_at timestamptz) returns boolean
  language sql stable as $$
  select agent_talk_told(p_reader, p_people, p_summarized_at, agent_rules_since())
$$;

-- Whether this person may read every message that was in a talk by then. `p_keys`: those that an agent of the
-- workspace holds for them, null for the person's own. A definer: nobody sees a message that is hidden from them.
-- DEV-37456: a caller asks for the person it counts as (message_person(), 420-agent-messages.sql) and is
-- refused for anybody else, and for nobody (null). Asked for another, it told every caller of the workspace
-- whether that person reads all of a talk, one that is closed to the caller too. The worker writes for a named
-- person and has no principal (withWorkspaceWorker): it is answered as before. plpgsql, to refuse, and it
-- keeps its plan.
-- DEV-37813: and a caller reads with the keys it holds (readable_access_keys(), 377-agent-person-keys.sql),
-- whatever `p_keys` says. Handed the id of a rule that does not admit her, a member was told `true` of a
-- talk that is closed to her, and `false` with any other id: which key hides it. Every route gives
-- readable_access_keys() or nothing. For the person and their own agents nothing is what they hold
-- (agent_person_keys says it as readable_access_keys does), and a team agent, which reads with keys of its
-- own, is given them by every route that asks for it. The worker's `p_keys` count as before.
create or replace function agent_talk_was_open(p_talk uuid, p_by timestamptz, p_person uuid, p_keys uuid[] default null) returns boolean
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_keys uuid[];
begin
  if app_principal_id() is not null then
    if (p_person = message_person()) is not true then
      raise exception 'whether a talk was open is asked for the caller''s own person' using errcode = 'OB403';
    end if;
    v_keys := readable_access_keys();
  else
    v_keys := coalesce(p_keys, agent_person_keys(app_workspace_id(), p_person));
  end if;
  return not exists (
    select 1 from agent_messages m
     where m.workspace_id = app_workspace_id() and m.talk_id = p_talk and m.state in ('ready', 'delivered')
       and coalesce(m.ready_at, m.created_at) <= p_by
       and not agent_may_read(m, p_person, v_keys, (select agent_rules_since())));
end $$;
-- The whole question, for one reader. A summary is made from all messages of its talk, and a person in the
-- talk may be left out of some: they are told what was written while they could read everything in it, and
-- nothing that was written later.
create or replace function agent_talk_tells(k agent_talks, p_person uuid, p_keys uuid[] default null) returns boolean
  language sql stable as $$
  select agent_talk_told(p_person, k.person_ids, k.summarized_at)
     and (k.summarized_at is null
          or (k.audience_id = k.workspace_id and k.access_keys is null
              and coalesce(k.access_checked_at >= agent_rules_since(), agent_rules_since() is null))
          or agent_talk_was_open(k.id, k.summarized_at, p_person, p_keys))
$$;

-- The name of this job is hidden from now on. What a model is writing just now is not saved: it compares
-- `unsummarized` of a talk, and `summarized_at` of a job, which both change here. Talks first, then jobs,
-- each in the order of their ids, as a send locks them (count_agent_message).
create or replace function hide_agent_names(p_job uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid; v_person uuid; v_reader uuid; v_keys uuid[]; v_talks uuid[]; v_beside uuid[]; v_since timestamptz;
  -- Long ago, and another moment each time: neither told nor as it was read.
  v_closed timestamptz := now() - interval '1000 years';
begin
  -- Who reads this job by the key that started it: its person, or a team agent itself (agent_session_reader).
  select s.workspace_id, s.person_id, coalesce(p.owner_principal_id, p.id, s.principal_id) into v_ws, v_person, v_reader
    from agent_sessions s left join principals p on p.id = s.principal_id where s.id = p_job;
  -- The keys of what is hidden in it: of its top session, and of each session of it that is private or
  -- has a key for one folder. A session of another key of its person can be in a job (putSession).
  v_keys := array(select distinct h.principal_id from agent_sessions h
                   where (h.job_id = p_job or h.job_id is null and h.root_id = p_job)
                     and (h.id = p_job or h.private or h.limited));
  v_since := (select max(r.activated_at) from access_rules r where r.workspace_id = v_ws and r.state = 'active');
  -- Not one that this person alone reads.
  select array_agg(t.id) into v_talks from (
    select k.id from agent_talks k
     where k.workspace_id = v_ws and k.id in (select l.talk_id from agent_talk_jobs l where l.workspace_id = v_ws and l.job_id = p_job)
       and (k.audience_id = v_ws or cardinality(k.person_ids) > 1)
     order by k.id for no key update) t;
  update agent_talks k set unsummarized = k.unsummarized + 1,
                           summarized_at = case when k.summarized_at is not null then v_closed end
   where k.id = any (v_talks);
  delete from agent_message_words w using agent_talks k
   where w.id = k.id and k.id = any (v_talks) and cardinality(k.person_ids) > 1;
  update agent_message_words w set audience_id = w.person_ids[1] where w.id = any (v_talks);

  select array_agg(distinct job) filter (where job <> p_job) into v_beside
    from agent_talks k cross join unnest(k.job_ids) job where k.id = any (v_talks);
  perform 1 from agent_jobs j where j.id = p_job or j.id = any (v_beside) order by j.id for no key update;
  -- Its words stay for its person and are closed to everybody else, with their time (agent_job_told). A
  -- team agent that started the job is one of the others for what it does not read any more: a message
  -- that another key wrote in a talk which went with the hidden session. So while a rule is on its job
  -- is due once, also a quiet one with nothing open, and its words are written anew from what the agent
  -- reads now. With no rule nothing is closed and nothing is due for it: the agent is told the words as
  -- it was, the job is asked about as it ever was, and it keeps its name for everybody, its person too
  -- (a job whose words were closed to who started it is named anew, jobSummary in summaries.ts).
  update agent_jobs j
     set summary_open = false, summarized_at = v_closed,
         written_at = case when v_since is not null and num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
                           then v_closed else agent_job_words_at(j) end,
         unsummarized = greatest(j.unsummarized, ((v_since is not null and v_reader is distinct from v_person)
                                                  or (j.open_messages > 0 and coalesce(j.access_checked_at >= v_since, v_since is null)))::int)
   where j.id = p_job;
  update agent_message_words w set audience_id = v_person, access_checked_at = null where w.id = p_job and w.finds = 'job';
  -- A job that a team agent started is read by that agent (agent_jobs_app), and a session of another key
  -- of its person can be the hidden one in it. Then what was written about the job goes, its name too,
  -- and is written anew from what the agent may read (jobSummary in summaries.ts). Who the person's own
  -- agents are says agent_own (420-agent-messages.sql), here and below.
  if exists (select 1 from unnest(v_keys) k where not coalesce(agent_own(v_person, k, v_person, v_reader), false)) then
    update agent_jobs j
       set label_enc = null, title_enc = null, now_enc = null, summary_enc = null, written_at = null,
           unsummarized = greatest(j.unsummarized, 1)
     where j.id = p_job;
    delete from agent_message_words w where w.id = p_job and w.finds = 'job';
  end if;
  -- The jobs beside it told the sentences of those talks: what others than this person read of that goes.
  -- A team agent that works for this person is one of the others, and reads the summary of a job of its
  -- own key: it keeps that only where each hidden session here is one of its own key.
  -- Their own names stay for their person, and for everybody who was told them. Not for a team agent
  -- that reads the job by its own key (`team`) where a session of another key is hidden here (`kept`):
  -- while its job had no name, a talk with another job was told to the model by its first words, so the
  -- name can rest on a message of that session, which the agent reads no more. While a rule is on, its
  -- words are closed to it, as those of the job that turned are (agent_job_told), and written anew from
  -- what it reads now. Who else was told the name keeps it, as ever: its person and that person's own
  -- agents always, and everybody once the job is judged and its summary is for everybody.
  -- Each has another time than it had, half an hour ago: what a model is writing about it just now is
  -- not saved, and where words went it is due from now. When its words were written stays as it is for
  -- every other job (agent_job_words_at).
  update agent_jobs j
     set now_enc = case when o.others then null else j.now_enc end,
         summary_enc = case when o.others then null else j.summary_enc end,
         written_at = case when v_since is not null and o.team and o.kept then v_closed else agent_job_words_at(j) end,
         summarized_at = now() - interval '30 minutes',
         unsummarized = greatest(j.unsummarized, (o.others or j.summary_enc is null)::int)
    from (select b.id, b.summary_open or h.kept as others, h.kept, r.reader is distinct from b.person_id as team
            from agent_jobs b join agent_sessions s on s.id = b.id left join principals p on p.id = s.principal_id
                 cross join lateral (select coalesce(p.owner_principal_id, p.id, s.principal_id) as reader) r
                 cross join lateral (select exists (
                   select 1 from unnest(v_keys) k
                    where not coalesce(agent_own(v_person, k, b.person_id, r.reader), false)) as kept) h
           where b.id = any (v_beside)) o
   where j.id = o.id;
  delete from agent_message_words w using agent_jobs j
   where w.id = j.id and w.finds = 'job' and j.id = any (v_beside) and j.summary_enc is null;
  -- The paragraph on top of everybody else: it is written anew when they look again.
  update agent_board_visits v set brief_enc = null, brief_since = null, brief_at = null, brief_messages = null
   where v.workspace_id = v_ws and v.person_id <> v_person;
end $$;
-- The same for the worker, in its own workspace.
create or replace function close_agent_names(p_job uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from agent_sessions s where s.id = p_job and s.workspace_id = app_workspace_id()) then
    raise exception 'a name is closed in its own workspace' using errcode = 'OB403';
  end if;
  perform hide_agent_names(p_job);
end $$;

-- THE ONE RULE for a session whose folder was marked private, or whose key opens one folder only
-- (DEV-33784). From now on it shows to its person's agents alone, and so does what was written before:
-- its earlier messages and talks are for its own person, and for whoever sent a message or was given it,
-- who keeps that one. Nobody else reads them, finds them, or learns of them by a count, an order or a time.
--
-- This function is the one place that says so, by the audience it writes: the one a send gives a message
-- of such a session now (place_agent_message). The board, the search, the log, the waiting mail and the
-- summaries read that column, and none of them asks a session again: agent_messages_app, agent_talks_app
-- and agent_may_read (421), agent_message_open (422), and `open_` of a job, which is counted again here.
-- - Its messages: what it sent, what it got, and the notices that are stored with it, which are found by
--   the talks of its job.
-- - Their talks, whole: everybody reads all of a talk or nothing, so the other messages of such a talk
--   go with it, also one that another session of its job wrote. A message is for the same people as its
--   talk, always. Who is in such a talk keeps what they sent or were given.
-- - Its task: the name of its job is hidden (hide_agent_names), for a helper too once it wrote, as a
--   summary of the job may rest on that. What a model wrote for everybody is closed there, and is
--   written anew from what everybody may still read.
-- - A notice that names it beside the session it is stored with is found by no row, only by the pair
--   that was told (agent_overlaps): it loses its text, for everybody (forget_agent_notices, 426).
-- One that is turned back stays as it is.
--
-- No message may be left out, also not one that is on its way while the session turns: its send read the
-- session as open. Both take the lock of the audit event. A send that had it first is committed when this
-- function gets it, and its message is read in the second round below. A send that gets it later finds
-- the session turned, or its talk closed, and count_agent_message (421) refuses it: sent again, it goes
-- to the right people.
--
-- The messages first, in the order of their ids, then the lock of the audit event, as a check does
-- (agent_messages_judged), then talks and jobs, which forget_agent_notices and hide_agent_names lock in
-- the order of a send: each talk and job changed below is one of those. The few messages of the second
-- round are locked behind that lock: they were sent in the moment this waited for it.
-- The notices that lose their text are taken with them, in the same order: a receipt marks all that an
-- agent got in one statement (receivedMessages in take.ts), such a notice and a message of the session too.
-- With a session its sub-agents, which putSession turns right after it: their messages would else be locked
-- behind that lock too. And so would they as senders, when a session that ends writes for them (ended.ts).
create or replace function agent_session_hidden() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := new.workspace_id; v_job uuid := coalesce(new.job_id, new.root_id); v_ids uuid[];
  v_since timestamptz := (select max(r.activated_at) from access_rules r where r.workspace_id = new.workspace_id and r.state = 'active');
  v_all uuid[] := array(select s.id from agent_sessions s where s.id = new.id or s.root_id = new.id order by s.id);
begin
  -- Twice, each time as it is then: the second round reads again what the first one locked, and what was
  -- sent meanwhile. Each message is found by an index, its own ones by their session and the rest by
  -- their talk, and then by its id: never by going through the messages of a workspace.
  for v_round in 1..2 loop
    with own as (
      select f.id, f.talk_id from agent_messages f where f.from_id = any (v_all)
      union all select t.id, t.talk_id from agent_messages t where t.to_id = any (v_all)
      union all select n.id, n.talk_id from agent_talk_jobs l join agent_messages n on n.talk_id = l.talk_id
                 where l.workspace_id = v_ws and l.job_id = v_job and n.about_id = any (v_all)),
    theirs as (
      select o.id from own o
      union
      select w.id from (select distinct o.talk_id from own o where o.talk_id is not null) k
             join agent_messages w on w.talk_id = k.talk_id)
    select coalesce(array_agg(m.id) filter (where m.goes), '{}') into v_ids from (
      select m.id, t.ours and m.audience_id = v_ws as goes
        from (select a.id, bool_or(a.ours) as ours, bool_or(not a.ours) as named
                from (select o.id, true as ours from theirs o
                      union all
                      select n.id, false from unnest(v_all) s cross join lateral agent_notices_naming(s) n) a
               group by a.id) t
             join agent_messages m on m.id = t.id
       where m.workspace_id = v_ws and (m.audience_id = v_ws or t.named)
       order by m.id for no key update of m) m;
    if v_round = 1 then
      if new.state = 'ended' then
        perform pg_advisory_xact_lock(hashtextextended('agent_talks:' || s, 0)) from unnest(v_all) s;
      end if;
      perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
    end if;
  end loop;
  perform forget_agent_notices(new.id);
  if v_ids = '{}' then
    if new.id = v_job then perform hide_agent_names(v_job); end if;
    return null;
  end if;
  perform hide_agent_names(v_job);
  update agent_messages set audience_id = new.person_id where id = any (v_ids);
  update agent_message_words set audience_id = new.person_id where id = any (v_ids);
  update agent_talks k set audience_id = new.person_id
   where k.audience_id = v_ws and k.id in (select m.talk_id from agent_messages m where m.id = any (v_ids));
  update agent_jobs j
     set (open_messages, open_notes, open_last_at, open_last_note_at) = (
           select o.messages, o.notes, o.last_at, o.last_note_at from agent_job_open(j.id, v_ws, v_since) o)
   where j.id in (select coalesce(s.job_id, s.root_id) from agent_messages m
                    join agent_sessions s on s.id in (m.from_id, m.to_id, m.about_id) where m.id = any (v_ids));
  return null;
end $$;
select onebrain_deploy.trigger('agent_sessions', 'agent_sessions_hidden', $ddl$
create trigger agent_sessions_hidden after update of private, limited on agent_sessions
  for each row when ((new.private or new.limited) and not (old.private or old.limited))
  execute function agent_session_hidden()
$ddl$);

-- A message of a job was judged after the job got its summary, and everybody may read it: then the job is
-- due for a summary they may read too, and does not wait for its next message.
create or replace function agent_jobs_opened() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_since timestamptz := (select max(r.activated_at) from access_rules r where r.workspace_id = new.workspace_id and r.state = 'active');
begin
  -- A deploy gives a job that began after the last removal the time of that removal (433-agent-older-messages.sql).
  -- No rule ever hid anything in it, so everybody may read what they could before, and no model is asked again.
  if v_since is null and old.access_checked_at is null and new.open_messages = old.open_messages
     and exists (select 1 from agent_sessions s where s.id = new.id and s.started_at >= new.access_checked_at) then
    return new;
  end if;
  if coalesce(new.access_checked_at >= v_since, v_since is null) then
    new.unsummarized := greatest(new.unsummarized, 1);
    if new.tries = 0 then new.summarized_at := now() - interval '1000 years'; end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_jobs', 'agent_jobs_opened', $ddl$
create trigger agent_jobs_opened before update of open_messages, access_checked_at on agent_jobs
  for each row when (new.open_messages > 0 and not new.summary_open and new.messages = old.messages
                     and (new.open_messages > old.open_messages
                          or new.access_checked_at is distinct from old.access_checked_at))
  execute function agent_jobs_opened()
$ddl$);

-- What was written in this job that everybody may read once it is judged, its talks included. `offset 0`:
-- it is found by the job, whatever its caller asks of it. Else Postgres looks for that first, for each job
-- again, in all messages, when its statistics are from before the rule.
create or replace function agent_job_written(p_job uuid, p_workspace uuid) returns setof agent_messages
  language sql stable as $$
  select w.* from (
    select m.* from agent_messages m
     where m.job_id = p_job and m.talk_id is null and m.audience_id = p_workspace and m.state in ('ready', 'delivered')
    union all
    select m.* from agent_talk_jobs l cross join lateral (
             select n.* from agent_messages n where n.talk_id = l.talk_id offset 0) m
     where l.workspace_id = p_workspace and l.job_id = p_job and m.audience_id = p_workspace and m.state in ('ready', 'delivered')
    offset 0) w
$$;

-- The jobs from before the newest rule. `waits`: a message in one was not judged since, so nobody can say
-- what everybody may read of it. `hides`, of one that does not wait: it has a summary for everybody, and
-- that one may rest on a message that is hidden, or whose text went after its 30 days before anybody judged
-- it. Each stops at the first message that says so: with every message read it took 23 s right after a new
-- rule in a workspace of 20,000 jobs.
create or replace function agent_jobs_unsettled() returns table (id uuid, waits boolean, hides boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select j.id, w.waits, not w.waits and j.summary_open and exists (
           select 1 from agent_job_written(j.id, j.workspace_id) m
            where m.access_keys is not null or coalesce(m.access_checked_at < rules.since, true))
    from (select agent_rules_since() as since offset 0) rules
         join agent_jobs j on j.workspace_id = app_workspace_id() and coalesce(j.access_checked_at < rules.since, rules.since is not null)
         cross join lateral (
           select exists (select 1 from agent_job_written(j.id, j.workspace_id) m
                           where m.text_enc is not null and coalesce(m.access_checked_at < rules.since, true)
                             -- One nobody could tell about stays closed (433-agent-older-messages.sql): nothing waits for it.
                             and coalesce(m.access_unsure_at < rules.since, true)) as waits offset 0) w
$$;

-- What every member may read of this job by the rules since `p_since`, null for none: what a send and a verdict
-- count one by one (agent_jobs.open_*). A message that only removed rules covered is one of those: everybody
-- holds their keys (agent_person_keys, 421-agent-talks.sql).
create or replace function agent_job_open(p_job uuid, p_workspace uuid, p_since timestamptz)
  returns table (messages integer, notes integer, last_at timestamptz, last_note_at timestamptz)
  language sql stable as $$
  select count(*)::int, (count(*) filter (where o.talk_id is null))::int,
         max(o.created_at), max(o.created_at) filter (where o.talk_id is null)
    from (select m.talk_id, m.created_at, m.audience_id, m.access_keys, m.access_checked_at, m.state from agent_messages m
           where m.job_id = p_job and m.talk_id is null
          union all
          select m.talk_id, m.created_at, m.audience_id, m.access_keys, m.access_checked_at, m.state
            from agent_talk_jobs l join agent_messages m on m.talk_id = l.talk_id
           where l.workspace_id = p_workspace and l.job_id = p_job
             and exists (select 1 from agent_sessions s
                          where s.id in (m.from_id, m.to_id, m.about_id) and coalesce(s.job_id, s.root_id) = p_job)) o
   where o.audience_id = p_workspace and o.state in ('ready', 'delivered')
     and coalesce(o.access_checked_at >= p_since, p_since is null)
     and (o.access_keys is null
          or o.access_keys <@ array(select r.id from access_rules r where r.workspace_id = p_workspace and r.state = 'removed'))
$$;

-- These jobs are judged: counts what every member may read of them, and shows it again. `p_waiting` are the
-- jobs that are not: a summary that may name one of them goes, and is written anew. It holds the lock
-- of the workspace's log, as a send does while it counts, so call it with a few at a time. A summary for
-- everybody counts from the rule on (`summarized_at`), and the time its words were written at stays:
-- a team agent reads it as everybody does, and not by its own key before it is written anew.
create or replace function open_agent_jobs(p_since timestamptz, p_jobs uuid[], p_waiting uuid[]) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_job uuid; v_seen record; v_unsure boolean; v_at timestamptz := p_since;
begin
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  -- Counted without the rules that are gone by now, so it is not counted once more for them
  -- (recount_agent_jobs, 433-agent-older-messages.sql). Not when a rule came meanwhile: it is not counted for that one.
  if agent_rules_since() = p_since then
    v_at := greatest(p_since, (select max(r.removed_at) from access_rules r
                                where r.workspace_id = v_ws and r.state = 'removed' and r.activated_at is not null));
  end if;
  for v_job in select unnest(p_jobs) order by 1 loop
    select o.* into v_seen from agent_job_open(v_job, v_ws, p_since) o;
    v_unsure := exists (select 1 from agent_talk_jobs l join agent_talk_jobs o on o.talk_id = l.talk_id
                         where l.workspace_id = v_ws and l.job_id = v_job and o.job_id = any (p_waiting));
    update agent_jobs j
       set open_messages = v_seen.messages, open_notes = v_seen.notes, open_last_at = v_seen.last_at,
           open_last_note_at = v_seen.last_note_at, access_checked_at = v_at,
           summarized_at = case when j.summary_open then greatest(j.summarized_at, p_since) else j.summarized_at end,
           written_at = agent_job_words_at(j),
           now_enc = case when j.summary_open and v_unsure then null else j.now_enc end,
           summary_enc = case when j.summary_open and v_unsure then null else j.summary_enc end,
           unsummarized = case when j.summary_open and v_unsure then greatest(j.unsummarized, 1) else j.unsummarized end
     where j.id = v_job and j.workspace_id = v_ws;
    if v_unsure then
      delete from agent_message_words w using agent_jobs j where w.id = v_job and w.finds = 'job' and j.id = v_job and j.summary_open;
    else
      update agent_message_words w set access_checked_at = p_since
        from agent_jobs j where w.id = v_job and w.finds = 'job' and j.id = v_job and j.summary_open;
    end if;
  end loop;
end $$;

-- What was written about these talks before the rule names jobs that all are settled now: it counts again.
create or replace function tell_agent_talks(p_since timestamptz, p_limit integer) returns integer
  language sql volatile security definer set search_path = public, pg_temp as $$
  with settled as (
    select k.id from agent_talks k
     where k.workspace_id = app_workspace_id() and k.summarized_at < p_since and k.summarized_at > timestamptz '2000-01-01'
       and not exists (select 1 from agent_jobs j
                        where j.id = any (k.job_ids) and coalesce(j.access_checked_at < p_since, true))
     order by k.id limit p_limit for no key update),
  told as (
    update agent_talks k set summarized_at = p_since from settled where k.id = settled.id returning k.id)
  select count(*)::int from told
$$;

-- DEV-34938: THE WORDS OF A TEAM AGENT'S JOB from before the newest rule. The agent is told none of them
-- (agent_job_told), and a quiet job would go without its name until its next message. So such a job is due
-- once for each rule, and its words are written anew from what the agent reads under that rule: its own
-- key's messages at once, the others once they are judged. Once: `summarized_at` becomes the rule's time,
-- and only a job with an older one is taken, so a model that keeps answering badly is asked three times,
-- half an hour apart, as for any job, and a job the agent reads nothing of is asked about once. It is due
-- when the rule is half an hour old, and not one that is due already.
-- The deploy gave the words from before the column their time (JOB_WRITTEN_AT in src/migrate.ts), so
-- this is for two things: a new rule, and words without a time, which that deploy's fill has not
-- reached. Those get the time the deploy would have given them (agent_job_words_at), by which the agent
-- is told them already (agent_job_told), and are due only when that one is from before the rule (`told`).
-- Not a summary that every member reads (`summary_open`): the agent reads that one again as everybody
-- does, once its messages are judged (open_agent_jobs).
--
-- EVERY SUCH JOB, however old its last message is (DEV-35522). Until then only one of the last day was
-- taken, and an older one went without its name until its next message. So a rule costs one call of the
-- model for each job a team agent ever started that still has words about it, once, at the pace of the
-- minute's job: 100 jobs a minute for a workspace, those with the newest message first (dueSummaries in
-- summaries.ts), so a job somebody works in now never waits behind them.
--
-- In two steps, so a rule with many such jobs reads which ones there are once and not for each page
-- again (renewJobWords in summaries.ts): agent_jobs_to_renew gives their ids in the order of those, and
-- renew_agent_job_words takes a page of them, which it asks about once more with the rows locked.

-- Whether the words of job `j` are to be renewed for the rule of `p_since`: both steps ask this.
create or replace function agent_job_renewable(j agent_jobs, p_since timestamptz) returns boolean
  language sql stable as $$
  select p_since is not null and not j.summary_open
     and num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
     and (j.written_at is null or (not agent_job_told(j, p_since) and j.summarized_at < p_since))
     and not (j.unsummarized > 0 and j.summarized_at <= now() - interval '30 minutes')
$$;

-- The first step: the jobs of team agents whose words wait for that, in the order of their ids.
-- The keys that can be a team agent first, the workspace's own ones with a person (390-agent-person.sql),
-- then their sessions, then the jobs of those, each list as an array: so each is read by its index, by
-- the keys, the sessions and the jobs it names, and the planner has no other way. Never by going through
-- the jobs or the sessions of a workspace. As a join it did, by the statistics of the moment (DEV-34938:
-- 120,167 pages at 20,000 jobs and no team agent, each time a rule's job ran), and still a page for
-- each session of the workspace once the sessions were read first. So it reads a page or so for each
-- job a team agent started (some 22,800 at 20,000 of them), and locks none.
--
-- DEV-36092: AND NOTHING OF THEM WHEN NONE CAN WAIT. That page for each job was read at every run, also
-- once every job had been taken: 22,223 pages at 20,000 jobs with none waiting, each time a message was
-- judged. A job that waits has words, is not for everybody, and has no time for its words or was due by
-- a time from before the rule (agent_job_old, the half of agent_job_renewable that the row alone says, by
-- agent_jobs_old_idx). A job that was taken is due by the rule's time, so it is one of those no more.
-- So first whether the workspace has one such job at all, anybody's: none, and nothing else is read.
-- Else up to 500 of them, and no more than team agents have jobs: when that is all of them, the jobs of
-- team agents among them are read, and else the jobs of team agents as before. So it reads at most 500
-- jobs more than before, and none more where team agents have none: a workspace where only people's own
-- jobs are old ones reads none of them, as before.
--
-- THE LIMIT: IT READS LITTLE ONLY UP TO 500 SUCH JOBS, ANYBODY'S. A job of a person's own agent that has
-- words, is not for everybody and was summarized before the rule is one of them for good: nothing takes
-- it, as it is no team agent's. From the 501st on the list reads a page for each session of a team agent
-- again, as it did before DEV-36092, at each run. With one team agent and none of its jobs waiting:
--   jobs of the team agent | such jobs of people | pages | time
--                   20,000 |                   0 |     8 |
--                   20,000 |                 500 |   975 |
--                   20,000 |                 601 | 21,093 | 0.08 s
--                1,000,000 |                   0 |     8 |
--                1,000,000 |                 500 | 25,476 | 1.1 s
--                1,000,000 |                 601 | 1,033,356 | 7.1 s
-- (a busy machine; by another plan of the moment the last line was 50,824 pages and 3.0 s, and the 601
-- at 20,000 were 1,549 pages.) Up to 500 it still reads which sessions the team agents have, 25,000
-- pages of an index for a million.
-- No index and no other bound closes it. Whether a job is a team agent's is not on its row: its session
-- says so, by its key, and an index holds one table. The job's person narrows it to the people a team
-- agent works for, whose own closed jobs are the same rows. And a higher bound moves the 500 and costs
-- every workspace beyond it that much more at each run: up to the number of the team agents' sessions,
-- twice what it read before. It closes once the job's row says whose key started it, a column with an
-- index led by it: not done here.
-- A definer: the worker reads no principals. `p_since`: agent_rules_since(), and with none nothing is due.
select onebrain_deploy.index($ddl$
create index if not exists agent_jobs_old_idx on agent_jobs
  (workspace_id, (case when written_at is null then '-infinity'::timestamptz else summarized_at end), id)
  where not summary_open and num_nonnulls(label_enc, title_enc, now_enc, summary_enc) > 0
$ddl$);
create or replace function agent_job_old(j agent_jobs, p_since timestamptz) returns boolean
  language sql stable as $$
  select not j.summary_open and num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
     and (case when j.written_at is null then '-infinity'::timestamptz else j.summarized_at end) < p_since
$$;
create or replace function agent_jobs_to_renew(p_since timestamptz) returns setof uuid
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_team uuid[]; v_old uuid[];
begin
  -- The first row of the index, as every look at it: Postgres can only guess how many are from before a time.
  if p_since is null or not coalesce(p_since > (
       select case when j.written_at is null then '-infinity'::timestamptz else j.summarized_at end
         from agent_jobs j
        where j.workspace_id = v_ws and not j.summary_open
          and num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) > 0
        order by case when j.written_at is null then '-infinity'::timestamptz else j.summarized_at end limit 1), false) then
    return;
  end if;
  v_team := array(
    select s.id from agent_sessions s
     where s.workspace_id = v_ws and s.person_id <> s.principal_id
       and s.principal_id = any (array(
             select p.id from principals p
              where p.workspace_id = v_ws and p.owner_principal_id is null
                and p.person_principal_id is not null)));
  v_old := array(select j.id from agent_jobs j
                  where j.workspace_id = v_ws and agent_job_old(j, p_since)
                  order by case when j.written_at is null then '-infinity'::timestamptz else j.summarized_at end
                  limit least(cardinality(v_team), 500) + 1);
  if cardinality(v_old) <= least(cardinality(v_team), 500) then
    v_team := array(select unnest(v_team) intersect select unnest(v_old));
  end if;
  return query
    select j.id from agent_jobs j
     where j.id = any (v_team) and j.workspace_id = v_ws and agent_job_renewable(j, p_since)
     order by j.id;
end $$;

-- The second step: of the jobs `p_jobs`, those that still wait are due, or have their time. It asks
-- again whether each is a team agent's and waits, with the row locked: a model may have written its
-- words meanwhile, and another run may have taken it, so no job is due twice for one rule. In the order
-- of their ids, as a send locks jobs. Each is read by its id, and so are its session and that one's key,
-- asked for each job by itself: as a join the planner could read every session of the team agents for
-- a page. Some 38 pages for a job, the write with every index of the table included, however many
-- jobs there are (18,440 for 500 at 1,000 jobs of an agent, 19,140 at 20,000).
create or replace function renew_agent_job_words(p_since timestamptz, p_jobs uuid[]) returns integer
  language sql volatile security definer set search_path = public, pg_temp as $$
  with old as (
    select j.id, agent_job_told(j, p_since) as told
      from agent_jobs j
     where j.id = any (p_jobs) and j.workspace_id = app_workspace_id() and agent_job_renewable(j, p_since)
       and coalesce((
             select p.workspace_id = app_workspace_id() and p.owner_principal_id is null
                    and p.person_principal_id is not null
               from agent_sessions s join principals p on p.id = s.principal_id
              where s.id = j.id and s.workspace_id = app_workspace_id() and s.person_id <> s.principal_id), false)
     order by j.id for no key update of j),
  due as (
    update agent_jobs j
       set unsummarized = case when old.told then j.unsummarized else greatest(j.unsummarized, 1) end,
           summarized_at = case when old.told then j.summarized_at else greatest(j.summarized_at, p_since) end,
           written_at = agent_job_words_at(j)
      from old where j.id = old.id returning j.id)
  select count(*)::int from due
$$;

-- Both steps in one, the first `p_limit` jobs: what the worker of before DEV-35522 calls while a deploy
-- runs, until it took none.
create or replace function renew_agent_job_words(p_since timestamptz, p_limit integer) returns integer
  language sql volatile security definer set search_path = public, pg_temp as $$
  select renew_agent_job_words(p_since, array(select t.id from agent_jobs_to_renew(p_since) t (id) order by t.id limit p_limit))
$$;
revoke execute on function agent_job_renewable(agent_jobs, timestamptz), agent_jobs_to_renew(timestamptz),
  agent_job_old(agent_jobs, timestamptz), agent_jobs_timely(uuid, integer), agent_jobs_ended(uuid),
  renew_agent_job_words(timestamptz, uuid[]), renew_agent_job_words(timestamptz, integer) from public;
grant execute on function agent_jobs_timely(uuid, integer), agent_jobs_ended(uuid) to onebrain_worker;
grant execute on function agent_jobs_to_renew(timestamptz), renew_agent_job_words(timestamptz, uuid[]),
  renew_agent_job_words(timestamptz, integer) to onebrain_worker;

revoke execute on function message_summaries_waiting(), agent_talks_in(uuid, boolean), agent_talk_done(),
  agent_job_told(timestamptz, timestamptz), agent_job_told(agent_jobs, timestamptz), agent_job_words_at(agent_jobs),
  hide_agent_names(uuid), close_agent_names(uuid), agent_session_hidden(), agent_jobs_opened(), agent_jobs_unsettled(), agent_job_written(uuid, uuid),
  agent_job_open(uuid, uuid, timestamptz),
  open_agent_jobs(timestamptz, uuid[], uuid[]), tell_agent_talks(timestamptz, integer),
  agent_ended_at(agent_sessions, agent_sessions), agent_unanswered(uuid), agent_unheard(uuid, integer), agent_overdue(uuid, integer), agent_talk_due(agent_talks),
  agent_job_due(agent_jobs, agent_sessions), agent_talk_told(uuid, uuid[], timestamptz),
  agent_talk_told(uuid, uuid[], timestamptz, timestamptz), agent_talk_tells(agent_talks, uuid, uuid[]),
  agent_talk_was_open(uuid, timestamptz, uuid, uuid[]), agent_talk_let_go(agent_talks) from public;
grant execute on function message_summaries_waiting(), agent_talks_in(uuid, boolean), close_agent_names(uuid),
  agent_jobs_unsettled(), open_agent_jobs(timestamptz, uuid[], uuid[]), tell_agent_talks(timestamptz, integer),
  agent_ended_at(agent_sessions, agent_sessions), agent_unanswered(uuid), agent_unheard(uuid, integer), agent_overdue(uuid, integer), agent_talk_due(agent_talks),
  agent_job_due(agent_jobs, agent_sessions), agent_job_words_at(agent_jobs), agent_talk_let_go(agent_talks) to onebrain_worker;
grant execute on function agent_talk_told(uuid, uuid[], timestamptz), agent_talk_told(uuid, uuid[], timestamptz, timestamptz),
  agent_talk_tells(agent_talks, uuid, uuid[]), agent_talk_was_open(uuid, timestamptz, uuid, uuid[]),
  agent_job_told(timestamptz, timestamptz), agent_job_told(agent_jobs, timestamptz) to onebrain_app, onebrain_worker;
-- agent_job_told asks it with the row its caller reads: it says nothing that row does not.
grant execute on function agent_job_words_at(agent_jobs) to onebrain_app;
