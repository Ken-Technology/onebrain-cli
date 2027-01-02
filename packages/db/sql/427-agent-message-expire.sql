-- DEV-33775: what agents wrote to each other is kept for 30 days. Then its text goes for good, with the
-- words it is found by. The message's row stays, and so does what came out of a talk. The daily
-- purge-deleted job does it (packages/domain/src/messages/expire.ts). The worker writes no audit event
-- itself, and the cutoff stands where nobody can pass a later one: so these are definers, as
-- purge_deleted (104-deleted.sql) is. The second half is for an erasure. Safe to run again.

-- The messages that still have a text, by time: what a batch and an erasure read by.
-- agent_messages_created_idx would walk every message that was emptied before, each night more of them.
-- A send adds one entry.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_text_idx on agent_messages (workspace_id, created_at)
  where text_enc is not null
$ddl$);

-- The workspaces with a text to empty, but for one that is being deleted: its messages go with it. One
-- look into the index for each workspace: `offset 0` keeps the planner from turning it into a join, which
-- would read every message that has a text.
create or replace function message_expire_workspaces(p_before timestamptz) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select w.id from workspaces w
   where w.delete_requested_at is null
     and exists (select 1 from agent_messages m
                  where m.workspace_id = w.id and m.text_enc is not null
                    and m.created_at < least(p_before, now() - interval '30 days')
                 offset 0)
$$;

-- Empties the text of at most p_limit messages of the current workspace, oldest first, with the copy of a
-- question in their talk, and records how many in one audit event. Their words go by the trigger
-- agent_messages_words_gone (421). The cutoff is never later than 30 days before the database's own clock
-- (MESSAGE_KEEP_DAYS), so a stray call deletes nothing too early. Decrypts nothing, so it also works where
-- the workspace key is revoked. Answers how many. A message that somebody holds is left for the next
-- batch. `for no key update`: the foreign key of an answer that is being written would wait for a stronger
-- lock on its question.
create or replace function message_text_expire(p_before timestamptz, p_limit integer) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_ids uuid[];
  v_talks uuid[];
begin
  select array_agg(d.id), array_agg(distinct d.talk_id) filter (where d.kind = 'question')
    into v_ids, v_talks
    from (select m.id, m.talk_id, m.kind
            from agent_messages m
           where m.workspace_id = v_ws and m.text_enc is not null
             and m.created_at < least(p_before, now() - interval '30 days')
           order by m.created_at
           limit greatest(coalesce(p_limit, 0), 0)
             for no key update skip locked) d;
  if v_ids is null then
    return 0;
  end if;
  update agent_messages m set text_enc = null where m.workspace_id = v_ws and m.id = any (v_ids);

  -- Up to here no send waits. From here to the commit each does: the event below needs the lock of the
  -- workspace's log (audit_events_chain), and a send has that one before it takes its talk
  -- (count_agent_message), so it comes first here too, or the two would wait for each other.
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  -- And before the look at what is left: of two batches at once, each would see the other's question.
  perform 1 from agent_talks t
    where t.workspace_id = v_ws and t.id = any (v_talks) order by t.id for no key update;
  -- Nobody can answer what nobody can read: a talk waits since its oldest open question that still has
  -- its words, as count_agent_message says too. With none left, one that needed a person only for that
  -- is settled, and the copy of the question goes. A question the summary wrote itself, for a
  -- disagreement or a claimed approval, stays as a title does.
  update agent_talks t
     set asked_at = q.asked,
         state = case when q.over then 'settled' else t.state end,
         state_at = case when q.over then now() else t.state_at end,
         question_enc = case when q.over or q.bare then null else t.question_enc end,
         options_enc = case when q.over or q.bare then null else t.options_enc end
    from (select k.id, a.asked, k.state = 'needs' and w.asks and a.asked is null as over,
                 w.asks and not exists (select 1 from agent_messages m
                                         where m.workspace_id = v_ws and m.talk_id = k.id
                                           and m.kind = 'question' and m.text_enc is not null) as bare
            from agent_talks k
           cross join lateral (select coalesce(k.needs_why, 'unanswered') = 'unanswered' as asks) w
           cross join lateral (select min(m.created_at) as asked from agent_messages m
                                where m.workspace_id = v_ws and m.talk_id = k.id and m.kind = 'question'
                                  and m.answered_at is null and m.state in ('ready', 'delivered')
                                  and m.text_enc is not null
                                  and m.created_at > coalesce(k.decided_at, '-infinity')) a
           where k.workspace_id = v_ws and k.id = any (v_talks)) q
   where t.workspace_id = v_ws and t.id = q.id
     and (q.over or t.asked_at is distinct from q.asked
          or (q.bare and (t.question_enc is not null or t.options_enc is not null)));

  -- With the texts, so a run that is killed loses no count: one line for up to p_limit messages.
  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id, request_id, detail)
  values (
    v_ws,
    coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
    null,
    'message.expire',
    'workspace',
    v_ws,
    coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
    jsonb_build_object('messages', cardinality(v_ids)));
  return cardinality(v_ids);
end $$;

revoke execute on function message_expire_workspaces(timestamptz),
  message_text_expire(timestamptz, integer) from public;
grant execute on function message_expire_workspaces(timestamptz),
  message_text_expire(timestamptz, integer) to onebrain_worker;

-- An erasure masks its term in what agents wrote and in what a model wrote about it
-- (packages/domain/src/erasure/files.ts), a writer for each column, as
-- erase_set_rule_sentence (372-access-rules.sql) is: the write names the ciphertext the job read, and is
-- skipped when the row holds another by then. Answers whether it wrote. The stems of the text go with it.
-- A message, a talk and a job each have one row of them, by their own id: the search finds none of them
-- by its words until new ones are written.
do $do$ declare w text[]; begin
  foreach w slice 1 in array array[
    ['erase_set_message_text', 'agent_messages', 'text_enc'],
    ['erase_set_talk_title', 'agent_talks', 'title_enc'],
    ['erase_set_talk_detail', 'agent_talks', 'detail_enc'],
    ['erase_set_talk_question', 'agent_talks', 'question_enc'],
    ['erase_set_talk_options', 'agent_talks', 'options_enc'],
    ['erase_set_job_label', 'agent_jobs', 'label_enc'],
    ['erase_set_job_title', 'agent_jobs', 'title_enc'],
    ['erase_set_job_now', 'agent_jobs', 'now_enc'],
    ['erase_set_job_summary', 'agent_jobs', 'summary_enc']
  ] loop
    execute format($ddl$
create or replace function %1$I(p_erasure uuid, p_id uuid, p_old bytea, p_new bytea) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update %2$I set %3$I = p_new where workspace_id = app_workspace_id() and id = p_id and %3$I = p_old;
  if not found then return false; end if;
  delete from agent_message_words where workspace_id = app_workspace_id() and id = p_id;
  return true;
end $$
$ddl$, w[1], w[2], w[3]);
    execute format('revoke execute on function %I(uuid, uuid, bytea, bytea) from public', w[1]);
    execute format('grant execute on function %I(uuid, uuid, bytea, bytea) to onebrain_worker', w[1]);
  end loop;
end $do$;

-- What a session says of itself, its task line and in readable text its repository and its branch, has no
-- stems. A job has the id of its top session, and its stems stay. The branch of the files a session
-- changed goes by the session too: one write masks it in all of them that hold the same one.
do $do$ declare w text[]; begin
  foreach w slice 1 in array array[
    ['erase_set_agent_task', 'agent_sessions', 'id', 'task_enc', 'bytea'],
    ['erase_set_agent_repo', 'agent_sessions', 'id', 'repo', 'text'],
    ['erase_set_agent_branch', 'agent_sessions', 'id', 'branch', 'text'],
    ['erase_set_file_branch', 'agent_files', 'session_id', 'branch', 'text']
  ] loop
    execute format($ddl$
create or replace function %1$I(p_erasure uuid, p_id uuid, p_old %5$s, p_new %5$s) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update %2$I set %4$I = p_new
   where workspace_id = app_workspace_id() and %3$I = p_id and %4$I = p_old;
  return found;
end $$
$ddl$, w[1], w[2], w[3], w[4], w[5]);
    execute format('revoke execute on function %1$I(uuid, uuid, %2$s, %2$s) from public', w[1], w[5]);
    execute format('grant execute on function %1$I(uuid, uuid, %2$s, %2$s) to onebrain_worker', w[1], w[5]);
  end loop;
end $do$;

-- The paragraph on top of the board, of everybody in the workspace: it is written anew when its person
-- looks again. One a model is writing just now has no text yet: without brief_since it is not kept.
create or replace function erase_agent_briefs(p_erasure uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update agent_board_visits
     set brief_enc = null, brief_since = null, brief_at = null, brief_messages = null
   where workspace_id = app_workspace_id();
end $$;

revoke execute on function erase_agent_briefs(uuid) from public;
grant execute on function erase_agent_briefs(uuid) to onebrain_worker;
