-- DEV-33588: a person's own words on the message board. Safe to run again.

-- Into a talk the person may read, and to nobody else than that talk may be read by. The policy on
-- agent_messages says who may write by_person at all, but by the id message_person() gives, which for
-- an agent of the workspace that nobody was picked for is its own: so the writer must be a user too.
-- Not a definer: agent_talks is read as the caller.
create or replace function agent_messages_person() returns trigger
  language plpgsql set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from principals p where p.id = new.from_person_id and p.kind = 'user') then
    raise exception 'only a person writes as a person' using errcode = 'OB403';
  end if;
  -- One that waits for its check has no audience yet: its delivery takes the talk's
  -- (agent_messages_access, 425-agent-message-access.sql, which runs before this).
  if new.kind <> 'note' or not exists (
       select 1 from agent_talks t
        where t.workspace_id = new.workspace_id and t.id = new.talk_id
          and (t.audience_id = new.audience_id or (new.state = 'checking' and new.audience_id is null))) then
    raise exception 'a person writes into a talk they may read' using errcode = 'OB403';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_person', $ddl$
create trigger agent_messages_person before insert on agent_messages
  for each row when (new.by_person) execute function agent_messages_person()
$ddl$);

-- A person's words settle the questions their row names, and no other: answerTalk
-- (packages/domain/src/messages/person.ts) names those the person had before them. A question of a
-- session that somebody else made private stays open: nobody could bring its agent the answer. So does
-- one whose asker did not get these words, as they wait for their check against the access rules or were
-- held back, though others in the talk got them: whoever writes them has the asker's row come first. For
-- an asker that ended, the words go to whoever started it, an agent of the same person, and that row
-- counts the same: else the asker's side read off its question that an answer was written and held back.
-- A row settles only once it is delivered, by the send or by the worker. A definer: the questions went to
-- agents of other people too, and agent_messages_guard lets a caller change only what its own agents got.
create or replace function agent_questions_settled() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update agent_messages m set answered_at = now()
    from (select q.id from agent_messages q
                 join agent_sessions s on s.id = q.from_id join agent_sessions r on r.id = s.root_id
           where q.workspace_id = new.workspace_id and q.talk_id = new.talk_id and q.id = any (new.answers)
             and q.kind = 'question' and q.answered_at is null
             and (s.person_id = new.from_person_id or not (s.private or s.limited))
             and (q.from_id = new.to_id
                  or (agent_ended_at(s, r) is not null and new.to_person_id = s.person_id)
                  or not exists (
                   select 1 from agent_messages w
                    where w.workspace_id = new.workspace_id and w.talk_id = q.talk_id
                      and (w.to_id = q.from_id
                           or (agent_ended_at(s, r) is not null and w.to_person_id = s.person_id))
                      and w.by_person and w.from_person_id = new.from_person_id and q.id = any (w.answers)
                      and w.state in ('checking', 'refused')))
           order by q.id for no key update of q) open
   where m.id = open.id;
  return null;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_questions_settled', $ddl$
create trigger agent_questions_settled after insert or update of state on agent_messages
  for each row when (new.by_person and new.state = 'ready') execute function agent_questions_settled()
$ddl$);
revoke execute on function agent_messages_person(), agent_questions_settled() from public;

-- DEV-34938: A QUESTION NOBODY IS LEFT TO READ THE ANSWER TO. A session asked somebody's session, that one
-- turned private, and the asker ended. The talk is kept to the own agents of the one that turned, and
-- the session above the asker is a team agent's, which reads nothing of such a talk: so no agent may be
-- handed the person's answer (readersOf in packages/domain/src/messages/person.ts), and the talk asked
-- that person for good. Their answer settles the question without a message: the words go to nobody.
-- Only what is the caller's own to settle: a person, and questions of that person's own sessions that
-- have ended, of this talk, still open. Whether somebody is left to read says the caller (answerTalk):
-- a person who settles a question of their own agent that has ended takes nothing from anybody.
-- Ended, here: the session said so, or the one it runs in did (`state`). Not one that was only quiet
-- for its 11 minutes, as agent_ended_at (428) counts it: that one can come back and still waits for its
-- answer, which no message would hold. Its question stays open, the caller is told that nobody would
-- read the words (409 `ended`), the talk goes on asking, and the answer goes once the asker is back.
-- One that said it ended can come back too, under the same session id: its report opens what was settled
-- here again (reopen_agent_questions below).
-- The talk then stands as after a person's word (count_agent_message, 421): open, written anew by the
-- next minute, and asked again when another question of it waits. No message, so no count of the talk
-- or of a job moves. `p_answer`: the page's own id of this answer. No message holds it, so the
-- questions it settled do (answer_id, which a question has no other use for): the same request once
-- more finds them by it, and is told what became of the words, as for any answer (talkNow in person.ts:
-- the person reads what their own agents sent).
-- The questions first, in the order of their ids, then the lock of the audit event
-- and the talk, as a send. A definer: the questions went to another person's agent, and only the
-- receiver changes a message (agent_messages_guard).
drop function if exists settle_agent_questions(uuid, uuid[]);
create or replace function settle_agent_questions(p_talk uuid, p_questions uuid[], p_answer uuid) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_me uuid := app_principal_id(); v_ids uuid[]; v_decided timestamptz; v_asked timestamptz;
begin
  if not exists (select 1 from principals p where p.id = v_me and p.kind = 'user')
     or not exists (select 1 from workspace_members w where w.workspace_id = v_ws and w.principal_id = v_me) then
    raise exception 'only a person settles a question of their own agent' using errcode = 'OB403';
  end if;
  select array_agg(o.id) into v_ids from (
    select q.id from agent_messages q
           join agent_sessions s on s.id = q.from_id join agent_sessions r on r.id = s.root_id
     where q.workspace_id = v_ws and q.talk_id = p_talk and q.id = any (p_questions)
       and q.kind = 'question' and q.answered_at is null and q.state in ('ready', 'delivered')
       and q.from_person_id = v_me and s.workspace_id = v_ws and s.person_id = v_me
       and 'ended' in (s.state, r.state)
     order by q.id for no key update of q) o;
  if v_ids is null then return 0; end if;
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  select k.decided_at into v_decided from agent_talks k
   where k.workspace_id = v_ws and k.id = p_talk for no key update;
  update agent_messages set answered_at = now(), answer_id = p_answer where workspace_id = v_ws and id = any (v_ids);
  -- As count_agent_message: one whose words are gone waits for nobody, nor one from before a person
  -- decided the talk.
  select min(q.created_at) into v_asked from agent_messages q
   where q.workspace_id = v_ws and q.talk_id = p_talk and q.kind = 'question' and q.answered_at is null
     and q.state in ('ready', 'delivered') and q.text_enc is not null
     and q.created_at > coalesce(v_decided, '-infinity');
  update agent_talks k
     set asked_at = v_asked, state = 'open', unsummarized = k.unsummarized + 1,
         state_at = case when k.state = 'open' then k.state_at else now() end
   where k.workspace_id = v_ws and k.id = p_talk;
  return cardinality(v_ids);
end $$;
revoke execute on function settle_agent_questions(uuid, uuid[], uuid) from public;
grant execute on function settle_agent_questions(uuid, uuid[], uuid) to onebrain_app;

-- DEV-35522: THE ASKER IS BACK. A session that said it ended can report again under the same session id, as one
-- that is resumed does (putSession in packages/domain/src/messages/sessions.ts). A question of it that was
-- settled with no message meanwhile has no answer anywhere: the words went to nobody. So with that report it is
-- open again, as it was until its person answered: the talk asks for it again (asked_at), the next minute sees
-- what is due for it (agent_overdue, 428), and an answer goes to the asker once it comes. The same request as before goes too: no question holds its id any more (talkNow in person.ts).
-- Which questions: those that hold the id of an answer no message of a person has (answer_id, which a question
-- gets from settle_agent_questions alone), of this session, and for a top session of those that run in it:
-- they counted as ended by its word, and the answer for one of them that has ended goes to the session above
-- it (readersOf in person.ts). A sub-agent that reports while its session still says it ended opens its own.
-- One that only was quiet never had a question settled so, and nothing is found for it.
-- Only for the caller's own session, by its key and its person, and only once it does not say that it ended.
-- The questions first, in the order of their ids, then the lock of the audit event and the talks in the order
-- of theirs, as settle_agent_questions and a send. A talk that needs somebody for another reason goes on
-- needing them, and any other is open again and written anew. No event: a state of a session records none.
-- A definer: the questions went to another person's agent, and nobody but definers writes a talk.
create or replace function reopen_agent_questions(p_session uuid) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_ids uuid[]; v_talks uuid[]; v_talk uuid; v_decided timestamptz; v_asked timestamptz;
begin
  if not exists (select 1 from agent_sessions s
                  where s.workspace_id = v_ws and s.id = p_session and s.principal_id = app_principal_id()
                    and s.person_id = message_person() and s.state <> 'ended') then
    raise exception 'a session opens its own questions again, once it is back' using errcode = 'OB403';
  end if;
  select array_agg(o.id), array_agg(distinct o.talk_id) into v_ids, v_talks from (
    select q.id, q.talk_id from agent_messages q
     where q.workspace_id = v_ws and q.kind = 'question' and q.answered_at is not null and q.answer_id is not null
       and q.from_id = any (array(select s.id from agent_sessions s
                                   where s.workspace_id = v_ws and (s.id = p_session or s.root_id = p_session)))
       and not exists (select 1 from agent_messages w
                        where w.workspace_id = v_ws and w.talk_id = q.talk_id and w.by_person
                          and w.answer_id = q.answer_id)
     order by q.id for no key update of q) o;
  if v_ids is null then return 0; end if;
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  update agent_messages set answered_at = null, answer_id = null where workspace_id = v_ws and id = any (v_ids);
  for v_talk in select t from unnest(v_talks) t order by 1 loop
    select k.decided_at into v_decided from agent_talks k
     where k.workspace_id = v_ws and k.id = v_talk for no key update;
    -- As settle_agent_questions and count_agent_message: one whose words are gone waits for nobody, nor one
    -- from before a person decided the talk.
    select min(q.created_at) into v_asked from agent_messages q
     where q.workspace_id = v_ws and q.talk_id = v_talk and q.kind = 'question' and q.answered_at is null
       and q.state in ('ready', 'delivered') and q.text_enc is not null
       and q.created_at > coalesce(v_decided, '-infinity');
    update agent_talks k
       set asked_at = v_asked, unsummarized = k.unsummarized + 1,
           state = case when k.state = 'needs' then k.state else 'open' end,
           state_at = case when k.state in ('needs', 'open') then k.state_at else now() end
     where k.workspace_id = v_ws and k.id = v_talk;
  end loop;
  return cardinality(v_ids);
end $$;
revoke execute on function reopen_agent_questions(uuid) from public;
grant execute on function reopen_agent_questions(uuid) to onebrain_app;

-- DEV-36091: whether a rule that was on has been removed. What it refused stays refused, so a talk goes on
-- telling whoever wrote the words which agents never got them (getTalk in packages/domain/src/messages/board.ts).
-- It says nothing of the rule. plpgsql, as agent_rules_since() (421-agent-talks.sql).
create or replace function agent_rules_went() returns boolean
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return exists (select 1 from access_rules
                  where workspace_id = app_workspace_id() and state = 'removed' and activated_at is not null);
end $$;
revoke execute on function agent_rules_went() from public;
grant execute on function agent_rules_went() to onebrain_app;

-- DEV-34212: the worker writes why it refused a message (MESSAGE_REFUSALS in packages/db/src/schema.ts), and
-- only the sender's person reads a refused row (agent_messages_app, 421-agent-talks.sql). A person hears it
-- from the board: which agents did not get their words, as a rule keeps it from them, as the rules could not
-- be checked, or as the agent cannot be reached any more (answerTalk, getTalk). Never which rule it was.
grant update (refused_why) on agent_messages to onebrain_worker;
