-- DEV-33727: One Brain tells whoever asked an agent that it ended without an answer: a sub-agent, and since
-- DEV-36092 a whole session too. Safe to run again.
--
-- As write_agent_notice (426-agent-overlaps.sql), for the same reason: a notice reads as from One Brain
-- itself, so the API's role cannot insert one. It writes this one here, only for an open question to an
-- agent of the caller that has ended, or whose session has, and once for each question. The question
-- stays open: a sub-agent's session, or a session that is resumed, may still answer it, and the board
-- asks a person.
--
-- DEV-34938: which asker is told is tellAskers' to say (packages/domain/src/messages/ended.ts): whoever
-- still sees the agent, also when the call that ends it is the one that turned it (DEV-36091).
-- DEV-37456: and these functions say the same, so that no caller has somebody outside told: the asker's
-- session `f` sees the agent `s` as `sees` in ended.ts has it, which is the policy of agent_sessions
-- for a caller of the asker's key (agent_own, 420-agent-messages.sql). tellAskers asks for a notice only
-- where that holds, in the same transaction. The API of before DEV-36091 asked for one to an asker
-- outside when one call turned the agent private and ended it: that call is refused by the one-notice
-- form below, and undone as a whole, the turn too.
--
-- DEV-36092: WHO WAS TOLD ALREADY IS DECIDED HERE, where no row policy hides a notice. tellAskers asked
-- it of agent_messages as the caller, and a team agent under an access rule does not read the notice it
-- caused (agent_messages_app, 421-agent-talks.sql: it is from its person, to somebody else's session,
-- and not judged yet, or with keys). So it took the question for one nobody was told of, the write
-- below refused the second notice, and that undid the whole call: such a session, once it had told an
-- asker, could not be put `ended` again, and one that was resumed stayed `working`. The same held for a
-- team agent's sub-agent from DEV-33727 on.

-- The open questions to an agent of the caller that nobody was told of yet: to `p_ended`, or with
-- `p_session` to it and every agent that runs in it. Ids of questions to the caller's own agents: who
-- asked, tellAskers reads as the caller.
--
-- DEV-37813: AND ONLY OF A QUESTION THE CALLER MAY READ. It named one with a key the caller does not
-- hold, to a team agent whose session held it, which `select ... from agent_messages` does not show
-- that caller. The `case` is the policy agent_messages_app (421-agent-talks.sql) for a question that is
-- ready or delivered and went to a session of the caller's own key: a change to that one changes this
-- one in the same pull request. Left out of it is what always holds here: a question is no notice,
-- and of the three ways a receiver's side has a message the last one, a session of the caller's key
-- that it went to, is `s`. tellAskers still joins the ids to agent_messages as the caller, so no route
-- gets another answer.
--
-- Every end of a session asks this, so for a session that nobody asked it reads none of what the
-- session received. It goes by the unique index of a question's name (agent_messages_ref_unique:
-- workspace, receiver, ref), which holds a question and nothing else: one look into that index, 2 pages,
-- and no row of agent_messages at 20,000 notes received. Where the workspace has only a few open
-- questions Postgres may read those instead (agent_messages_asked_idx), which is as little. By the
-- receiver alone (agent_messages_to_idx) it read every message the session ever got. `ref is not null`
-- says nothing new, as every question has one (agent_messages_question_check): it is there for the
-- planner, which else took the open questions of the whole workspace, however many. Not nothing at all:
-- no row that the end reads anyway counts the questions a session was asked.
create or replace function agent_ended_asked(p_ended uuid, p_session boolean) returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select q.id
    from agent_sessions s
    join agent_messages q on q.workspace_id = s.workspace_id and q.to_id = s.id and q.ref is not null
   where s.workspace_id = app_workspace_id()
     and s.id = any (case when p_session
                          then array(select a.id from agent_sessions a where a.root_id = p_ended)
                          else array[p_ended] end)
     and s.principal_id = app_principal_id() and s.person_id = message_person()
     and q.kind = 'question' and q.answered_at is null and q.state in ('ready', 'delivered')
     and case when q.from_person_id = (select message_person())
                   and ((select message_own())
                        or exists (select 1 from agent_sessions a
                                    where a.id = q.from_id and a.principal_id = (select app_principal_id()))) then true
              when (select message_person()) in (q.from_person_id, q.to_person_id)
                   and (q.access_keys is null or q.access_keys <@ (select readable_access_keys())) then true
              when q.audience_id = q.workspace_id
                   and (q.access_keys is null or q.access_keys <@ (select readable_access_keys()))
                   and ((select agent_rules_since()) is null
                        or q.access_checked_at >= (select agent_rules_since())) then true
              else false end
     -- Only the notice of an end is about somebody. One that no answer came in time (tellUnheard in summaries.ts),
     -- or that the agent could not be woken, says nothing of an end: whoever waits on hears of that too.
     and not exists (select 1 from agent_messages n
                      where n.reply_to = q.id and n.kind = 'notice' and n.about_id is not null)
$$;

-- Every notice of one end in one statement. DEV-36092: a round of five statements for each asker took
-- 9.5 s at 1,000 askers and 180 s at 10,000, on a busy machine. Now an end is 14 statements however many
-- asked: 2.2 s and 63 s. What is left is count_agent_message (421-agent-talks.sql), which still counts
-- each notice by itself and writes the row of the ended session's job once for each: 1,068,307 of the
-- 1,273,825 pages at 1,000 askers.
-- The arrays are the columns of the notices, one place in each for one notice. Each is checked as the
-- one-notice form below checked it, and one that fails refuses them all, as that did. A question that
-- somebody was told of already gets no second notice, and an asker that does not see the agent any more
-- gets none (DEV-37456, `seen`): neither refuses anything. The answer is the ids of the notices it
-- wrote, and the caller counts those alone.
--
-- DEV-37813: A NOTICE GOES WHERE ITS QUESTION'S TALK IS, AND NOWHERE ELSE. Both forms wrote whatever
-- talk, job and audience they were handed: a key put the notice of its own agent's end into a talk of
-- another person's own agents, for that person alone, and into a talk of another workspace. `placed`
-- says what place_agent_message (421-agent-talks.sql) gives for a notice from the agent that ended to
-- the asker, and a notice that names anything else refuses the call:
-- - the audience: the person of the one that ended when that one is private or limited, else the
--   asker's person when the asker is, else the workspace;
-- - no job: a notice is in a talk, and only a note inside a job has a job and no talk;
-- - the talk: the question's own while that has this audience. Else one of this workspace, this
--   audience and this pair (two jobs, or two sessions of one job) that was written in during the last
--   30 minutes: place_agent_message gives the newest of those, or makes one, and which one is newest
--   can change before this runs, so any of them passes.
-- A change to place_agent_message changes `placed` in the same pull request. tellAskers hands in what
-- place_agent_message answered a statement earlier in the same transaction. So its call is refused only
-- when a place moved in between: an asker, or another session of its talk, turned private right then.
-- tellAskers answers that as busy, and the end is sent again and placed anew, as count_agent_message
-- (40001) had it before this function checked the place. The check reads 14 pages more for one notice
-- and 13 for each of 1,000: 67,434 for 54,425, of the 1.3 million of that end.
--
-- DEV-37813: AND THE SIX ARRAYS HAVE ONE LENGTH, WITH AN ID AND A TEXT IN EVERY PLACE. Counted against
-- the ids alone, one id with two questions wrote the first and passed over the second, two questions
-- of the caller's own answered 23502, and a missing text wrote a notice with none. Now what is asked
-- for is counted against the rows given, and an array without a length (null) has no other's length.
-- Every refusal has one code and one text, so it tells nothing that the caller's own rows do not.
--
-- DEV-38062: AND AN ID THAT IS TAKEN IS REFUSED AS THE REST IS, with nothing written. One id for two
-- notices of one call, or the id of a message that is there, answered 23505 with the name of the index
-- and the id. Only the two indexes of a message's id are read as that, and Postgres names the one it
-- asks first: the primary key's, or (workspace_id, id) for an id of this workspace once the primary
-- key's index was built again (reindex concurrently) and is the newer. Another unique index that
-- fails is no fault of the call, and stays 23505. A call that is right in all else and refused still
-- says that its id is taken, in whichever workspace: an id is one of 2^122, and the caller made it.
create or replace function write_agent_ended_notices(p_ids uuid[], p_questions uuid[], p_texts bytea[],
                                                     p_talks uuid[], p_jobs uuid[], p_audiences uuid[])
  returns setof uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_me uuid := message_person(); v_many integer := cardinality(p_ids);
  v_given integer; v_open integer; v_written uuid[]; v_index text;
begin
  if v_many is not null and v_many = cardinality(p_questions) and v_many = cardinality(p_texts)
     and v_many = cardinality(p_talks) and v_many = cardinality(p_jobs) and v_many = cardinality(p_audiences) then
    begin
      with given as (
        select g.*, row_number() over (partition by g.question order by g.n) = 1 as first
          from unnest(p_ids, p_questions, p_texts, p_talks, p_jobs, p_audiences) with ordinality
               as g (id, question, text_enc, talk, job, audience, n)),
      asked as (
        select g.*, q.from_id, q.from_person_id, s.id as about,
               exists (select 1 from agent_messages n where n.reply_to = q.id and n.kind = 'notice' and n.about_id is not null) as told,
               not (s.private or s.limited)
                 or coalesce(agent_own(s.person_id, s.principal_id, f.person_id, agent_session_reader(f.id)), false) as seen
          from given g
          join agent_messages q on q.workspace_id = v_ws and q.id = g.question
          join agent_sessions s on s.workspace_id = v_ws and s.id = q.to_id
          join agent_sessions r on r.workspace_id = v_ws and r.id = s.root_id
          join agent_sessions f on f.workspace_id = v_ws and f.id = q.from_id
          cross join lateral (
            select case when s.private or s.limited then s.person_id
                        when f.private or f.limited then f.person_id else v_ws end as audience,
                   coalesce(s.job_id, s.root_id) <> coalesce(f.job_id, f.root_id) as crosses) placed
         where q.kind = 'question' and q.from_id is not null and q.answered_at is null
           and 'ended' in (s.state, r.state)
           and s.principal_id = app_principal_id() and s.person_id = v_me
           and g.id is not null and g.text_enc is not null
           and g.job is null and g.audience = placed.audience
           and exists (
             select 1 from agent_talks k
              where k.id = g.talk and k.workspace_id = v_ws and k.audience_id = placed.audience
                and case when exists (select 1 from agent_talks o
                                       where o.id = q.talk_id and o.audience_id = placed.audience)
                         then k.id = q.talk_id
                         else k.last_at > now() - interval '30 minutes'
                              and k.pair_low = least(case when placed.crosses then coalesce(s.job_id, s.root_id) else s.id end,
                                                     case when placed.crosses then coalesce(f.job_id, f.root_id) else f.id end)
                              and k.pair_high = greatest(case when placed.crosses then coalesce(s.job_id, s.root_id) else s.id end,
                                                         case when placed.crosses then coalesce(f.job_id, f.root_id) else f.id end)
                    end)),
      written as (
        insert into agent_messages (id, workspace_id, kind, state, from_person_id, to_id, to_person_id,
                                    about_id, reply_to, text_enc, ready_at, talk_id, job_id, audience_id)
        select o.id, v_ws, 'notice', 'ready', v_me, o.from_id, o.from_person_id, o.about, o.question,
               o.text_enc, now(), o.talk, o.job, o.audience
          from asked o where o.first and not o.told and o.seen
         order by o.n
        returning id)
      select (select count(*) from given), (select count(*) from asked), array(select w.id from written w)
        into v_given, v_open, v_written;
    exception when unique_violation then
      -- Nothing of the call is written and nothing counted, so it is refused below, as every other.
      get stacked diagnostics v_index = constraint_name;
      if v_index not in ('agent_messages_pkey', 'agent_messages_workspace_id_unique') then raise; end if;
    end;
  end if;
  if v_open is distinct from v_given or v_given is null then
    raise exception
      'each notice is about an open question to an agent of the caller that ended, in the talk it is placed in'
      using errcode = 'OB403';
  end if;
  return query select unnest(v_written);
end $$;

-- DEV-38062: THE NAME OF THE ONE-NOTICE FORM BELOW IS THAT FORM'S ALONE AGAIN. DEV-36092 gave the form
-- for several this name too, and DEV-37813 kept it there for one release, as a wrapper, for the API
-- that ran during that deploy. With two functions of six parameters under one name Postgres could not
-- choose for a call without types, as the API of before DEV-36092 makes it, and answered 42725. The
-- statement stays: a server that comes from a release which had the form still has it, and a rollback
-- to such a release puts it back until this file runs again. An API of DEV-36092, which calls the form
-- for several by this name, is answered 42883 from here on.
drop function if exists write_agent_ended(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]);

-- One notice, for the API of before DEV-36092 as long as it runs: it raises too when somebody was told
-- of the question already, and when its asker does not see the agent.
create or replace function write_agent_ended(p_id uuid, p_question uuid, p_text bytea,
                                             p_talk uuid, p_job uuid, p_audience uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from write_agent_ended_notices(array[p_id], array[p_question], array[p_text],
                                                          array[p_talk], array[p_job], array[p_audience])) then
    raise exception
      'the notice is about an open question to an agent of the caller that ended, once, to an asker that sees it'
      using errcode = 'OB403';
  end if;
end $$;

revoke execute on function agent_ended_asked(uuid, boolean),
  write_agent_ended_notices(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]),
  write_agent_ended(uuid, uuid, bytea, uuid, uuid, uuid) from public;
grant execute on function agent_ended_asked(uuid, boolean),
  write_agent_ended_notices(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]),
  write_agent_ended(uuid, uuid, bytea, uuid, uuid, uuid) to onebrain_app;
