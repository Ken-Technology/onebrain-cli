-- DEV-33774: One Brain tells two agents that they changed the same file. Safe to run again.
--
-- A notice reads as from One Brain itself, so the API's role cannot insert one
-- (agent_messages_app_insert, 421-agent-talks.sql): it writes it here, and only between two sessions
-- that agent_overlaps has for a file both changed, one of them the caller's own. A private one, or one
-- whose key opens one folder, meets only its person's own agents (agent_own, 420-agent-messages.sql): a
-- team agent that works for that person is none of them, so neither is told of the other. Where a notice
-- belongs comes from place_agent_message, and it is counted as any message. The worker's role inserts its
-- own itself.
create or replace function write_agent_notice(p_id uuid, p_to uuid, p_about uuid, p_text bytea,
                                              p_talk uuid, p_job uuid, p_audience uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_me uuid := message_person();
begin
  insert into agent_messages (id, workspace_id, kind, state, from_person_id, to_id, to_person_id,
                              about_id, text_enc, ready_at, talk_id, job_id, audience_id)
  select p_id, v_ws, 'notice', 'ready', v_me, t.id, t.person_id, a.id, p_text, now(), p_talk, p_job, p_audience
    from agent_sessions t join agent_sessions a on a.workspace_id = v_ws and a.id = p_about
   where t.workspace_id = v_ws and t.id = p_to
     and ((t.principal_id = app_principal_id() and t.person_id = v_me)
       or (a.principal_id = app_principal_id() and a.person_id = v_me))
     and (not (t.private or t.limited) or agent_own(t.person_id, t.principal_id, a.person_id, agent_session_reader(a.id)))
     and (not (a.private or a.limited) or agent_own(a.person_id, a.principal_id, t.person_id, agent_session_reader(t.id)))
     and exists (select 1 from agent_overlaps o
                   join agent_files one on one.session_id = o.first_id and one.path_hash = o.path_hash
                   join agent_files two on two.session_id = o.second_id and two.path_hash = o.path_hash
                  where o.workspace_id = v_ws and o.first_id = least(p_to, p_about)
                    and o.second_id = greatest(p_to, p_about));
  if not found then
    raise exception 'a notice is between two sessions that changed one file, one of them the caller''s'
      using errcode = 'OB403';
  end if;
end $$;

revoke execute on function write_agent_notice(uuid, uuid, uuid, bytea, uuid, uuid, uuid) from public;
grant execute on function write_agent_notice(uuid, uuid, uuid, bytea, uuid, uuid, uuid) to onebrain_app;

-- DEV-33784: a notice to an agent names up to ten others in its text, each with its branch and task, and is
-- stored with one of them (about_id; `tell` in packages/domain/src/messages/overlap.ts). Of the others the
-- rows say only what was written with it: the pair of each with the receiver, at the same moment
-- (agent_overlaps). So when one of those turns private, or its key is limited to one folder, the log, the
-- search, the talk and the receiver's own line would go on naming it: nothing in them knows that it is in
-- the text. From that moment the text of such a notice is gone, as after 30 days
-- (427-agent-message-expire.sql): its words go with it (agent_messages_words_gone), and it is handed to
-- nobody who did not have it yet. What a model wrote from it goes too, as hide_agent_names
-- (428-agent-summaries.sql) has it for a talk of the session's own job: the sentence of its talk, also for
-- one person alone in it, what the jobs in that talk said of it for others than the own agents of the
-- session's person (agent_own, 420-agent-messages.sql: a team agent that works for that person reads the
-- summary of a job of its own key, and is none of them), and
-- the paragraph on top of everybody else. All of it is written anew from what is left. The pair stays told.
-- The notice that is stored with the session stays as it is: whoever reads the session reads that one.
-- agent_session_hidden (428) calls this, for each session that turns, and has taken those notices before
-- with the messages of the session. Talks, then jobs, in the order of their ids, as a send locks them.
create or replace function agent_notices_naming(p_session uuid) returns table (id uuid)
  language sql stable as $$
  select n.id
    from (select o.second_id as other, o.created_at from agent_overlaps o where o.first_id = p_session
          union all
          select o.first_id, o.created_at from agent_sessions s
                 join agent_overlaps o on o.workspace_id = s.workspace_id and o.second_id = s.id
           where s.id = p_session) p
         join agent_messages n on n.to_id = p.other and n.created_at = p.created_at
   where n.kind = 'notice' and n.about_id is distinct from p_session and n.text_enc is not null
$$;
revoke execute on function agent_notices_naming(uuid) from public;

create or replace function forget_agent_notices(p_session uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid; v_person uuid; v_key uuid; v_talks uuid[]; v_jobs uuid[];
begin
  select s.workspace_id, s.person_id, s.principal_id into v_ws, v_person, v_key from agent_sessions s where s.id = p_session;
  with gone as (
    update agent_messages n set text_enc = null
     where n.id in (select named.id from agent_notices_naming(p_session) named)
    returning n.talk_id)
  select array_agg(distinct g.talk_id) into v_talks from gone g where g.talk_id is not null;
  if v_talks is null then return; end if;

  perform 1 from agent_talks k where k.id = any (v_talks) order by k.id for no key update;
  update agent_talks k
     set title_enc = null, detail_enc = null, question_enc = null, options_enc = null,
         unsummarized = k.unsummarized + 1
   where k.id = any (v_talks);
  delete from agent_message_words w where w.id = any (v_talks);

  select array_agg(distinct job) into v_jobs from agent_talks k cross join unnest(k.job_ids) job where k.id = any (v_talks);
  perform 1 from agent_jobs j where j.id = any (v_jobs) order by j.id for no key update;
  -- Due from now. Its name stays, and so does the time its words were written at (agent_job_words_at,
  -- 428). Not for a team agent that reads the job by its own key (`team`) when the session is none of
  -- that key (`kept`): its name can rest on the text that went, as on a message of a session that turned
  -- (hide_agent_names, 428), so while a rule is on its words are closed to it and written anew from what
  -- it reads now (agent_job_told).
  update agent_jobs j
     set now_enc = null, summary_enc = null, summarized_at = now() - interval '30 minutes',
         written_at = case when o.team and o.kept and exists (select 1 from access_rules r
                                                               where r.workspace_id = v_ws and r.state = 'active')
                           then now() - interval '1000 years' else agent_job_words_at(j) end,
         unsummarized = greatest(j.unsummarized, 1)
    from (select b.id, b.summary_open, r.reader is distinct from b.person_id as team,
                 -- Who reads the job by the key that started it, as hide_agent_names has it: gone with its session, nobody's own.
                 not coalesce(agent_own(v_person, v_key, b.person_id, r.reader), false) as kept
            from agent_jobs b
                 left join lateral (select coalesce(p.owner_principal_id, p.id, s.principal_id) as reader
                                      from agent_sessions s left join principals p on p.id = s.principal_id
                                     where s.id = b.id) r on true
           where b.id = any (v_jobs)) o
   where j.id = o.id and (o.summary_open or o.kept);
  delete from agent_message_words w using agent_jobs j
   where w.id = j.id and w.finds = 'job' and j.id = any (v_jobs) and j.summary_enc is null;
  update agent_board_visits v set brief_enc = null, brief_since = null, brief_at = null, brief_messages = null
   where v.workspace_id = v_ws and v.person_id <> v_person;
end $$;
revoke execute on function forget_agent_notices(uuid) from public;
