-- DEV-34831: a pool, one fixed address that several others stand behind. The tables agent_pools,
-- agent_pool_members, agent_pool_tasks and agent_pool_use are in schema.ts; this file holds who may
-- make a pool, which member is handed a message, which member can take a task, and what happens to a
-- task whose member cannot. Safe to run again.
--
-- A POOL HOLDS NO MAIL. Its row of agent_addresses has no principal and no session. A message to a
-- pool is written to the session of one member (packages/domain/src/messages/send.ts), so from the
-- moment it is stored it is a message to that member's own address: the access rules are checked
-- against that member, and the mail that waits, the line, the log, the board, the search and a key
-- for one folder (heard.ts) read it by the rules they have for that address. Nothing reads a pool.
--
-- THE TWO PLACES that decide, which the send, the worker, find and the routes ask:
--   agent_pool_pick: which member is handed a message. It names only a member whose session the
--     sender may write to directly (agent_may_write), so a pool never reaches an agent that the
--     sender could not message under its own address, and a member whose keys are all for one folder
--     gets from the pool what it gets there: its own person's agents' words.
--   agent_pool_takes: whether a member can take a task now, and if not, why.
--
-- A member that cannot take a task is skipped, and a question that waits with it and was not handed
-- out moves on (state `move`): the worker writes it to the next member as a new question with the
-- same name and takes the text off the first (movePoolTasks in packages/domain). With no member free
-- it stays where it is, is not handed out, and goes back to its member once that one can take it.
--
-- The API's role only reads these tables, and of agent_pool_use nothing.
--
-- A BOARD HAS NO POOL (app_board, 01-settings.sql): it makes none, changes, pauses and removes none
-- and reads none, of any role and also where its person stands in the pool themselves. Who gets the
-- work of an address goes on when the board's sign-in is over, and a board is an editor at most, as
-- with a wake webhook (WHO SETS ONE in 435-agent-webhooks.sql). agent_address_right asks who signed
-- in and lets a person's board through for their own address, so every function here that a caller
-- runs asks the mark beside it, and the policies of agent_pools and agent_pool_members do: to a board
-- a pool's name is one that nobody has, in find and for a send. The worker is no board.

-- Whether session `p_from` may write to session `p_to` under its own address, as a send decides it
-- (sendMessage in packages/domain/src/messages/send.ts, and mayWrite in ended.ts, which says the same
-- about two rows): it sees that session, which the row policy of agent_sessions says for a caller
-- (agent_sessions_app, 420-agent-messages.sql), and one in a private folder, or with a key for one
-- folder, writes to its person's own agents alone, and a fixed address also to and from the team agents
-- it names (agent_address_hears). Never to one that has ended.
-- packages/db/test/agent-pools.test.ts holds this against what the policy shows each kind of caller.
create or replace function agent_may_write(p_from uuid, p_to uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select t.state <> 'ended'
       and (not (t.private or t.limited)
            or coalesce(agent_own(t.person_id, t.principal_id, f.person_id, agent_session_reader(f.id)), false)
            or agent_address_hears(t.id, f.principal_id))
       and (not (f.private or f.limited or r.private or r.limited)
            or coalesce(agent_own(f.person_id, f.principal_id, t.person_id, agent_session_reader(t.id)), false)
            or agent_address_hears(f.id, t.principal_id))
      from agent_sessions f
      join agent_sessions r on r.id = f.root_id
      join agent_sessions t on t.workspace_id = f.workspace_id
     where f.id = p_from and t.id = p_to and f.workspace_id = app_workspace_id()), false)
$$;

-- Who answers question `p_message` in place of the agent it was asked of: that one's orchestrator, else another
-- agent on its job when whoever asked is not on it (a lead knows its own helpers), else one at work on the same
-- branch, as a session that took its work over is. One of the same
-- person, that reads with the same keys as whoever asked, that whoever asked may write to, and that has no question
-- of this name. A question goes on once: one that did has another of its name before it. One of a pool is that
-- pool's to bring on.
create or replace function agent_stands_in(p_message uuid) returns table (id uuid, address text, job_id uuid)
  language sql stable as $$
  select c.id, c.address, coalesce(c.job_id, c.root_id)
    from agent_messages m join agent_sessions s on s.id = m.to_id join agent_sessions f on f.id = m.from_id
         join agent_sessions c on c.workspace_id = m.workspace_id and c.person_id = m.from_person_id
         join agent_sessions r on r.id = c.root_id
   where m.id = p_message and m.from_person_id = m.to_person_id and c.id not in (m.to_id, m.from_id)
     and c.seen_at > now() - interval '1 day' and agent_ended_at(c, r) is null
     and (c.id = s.parent_id
          or (coalesce(c.job_id, c.root_id) = coalesce(s.job_id, s.root_id)
              and coalesce(f.job_id, f.root_id) <> coalesce(s.job_id, s.root_id))
          or (c.id = c.root_id and c.repo = s.repo and c.branch = s.branch and c.branch not in ('main', 'master')))
     and agent_session_reader(c.id) is not distinct from agent_session_reader(m.from_id)
     and agent_may_write(m.from_id, c.id)
     and not exists (select 1 from agent_pool_tasks p where p.message_id = m.id)
     and not exists (select 1 from agent_messages o where o.workspace_id = m.workspace_id and o.ref = m.ref
                        and ((o.from_id = m.from_id and o.id <> m.id) or o.to_id = c.id))
   order by (c.id = s.parent_id) desc nulls last, (coalesce(c.job_id, c.root_id) = coalesce(s.job_id, s.root_id)) desc,
            c.seen_at desc, c.id limit 1
$$;

-- Whether this member of this pool can take a task now: null when it can, else why not. Its owner
-- paused it in the pool; it said that it is busy until a time; nothing can wake it, as its address has
-- no webhook or one that is off; no key of its agent can take a message, so nothing is called for it
-- and its line stands still (agent_address_takes in 435-agent-webhooks.sql: paused, revoked, expired);
-- its webhook failed its last call, and the next try is not due.
-- A webhook whose giver could not give it now is none (agent_webhook_gives in 435, the one rule for
-- how long a webhook lives): the worker calls nothing where it says and removes it when a message
-- next needs it, so a task given to that member would go there first and move on a pass later.
create or replace function agent_pool_takes(p_pool uuid, p_member uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select case
             when a.session_id is null then 'gone'
             when m.paused_at is not null then 'paused'
             when m.busy_until > now() then 'busy'
             when h.id is null or not agent_webhook_gives(h.set_by, a.id) then 'no_webhook'
             when not h.enabled then 'webhook_off'
             when not agent_address_takes(a.id) then 'key_paused'
             when m.retry_at > now() then 'failing'
             else ''
           end
      from agent_pool_members m
      join agent_addresses a on a.id = m.member_id
      left join agent_webhooks h on h.address_id = a.id
     where m.pool_id = p_pool and m.member_id = p_member and m.workspace_id = app_workspace_id()), 'gone')
         -- '' above, so that no row and a member that takes are not the same answer.
         as takes
$$;
-- The same for the callers: null when it can. A board is told of no member (A BOARD HAS NO POOL).
create or replace function agent_pool_skip(p_pool uuid, p_member uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select case when app_board() then 'gone' else nullif(agent_pool_takes(p_pool, p_member), '') end
$$;

-- The line of a fixed address: the questions that have their turn, and those that wait. Read from the
-- rows of its calls (agent_wakes_open_idx, which holds only what is open), so the questions written to
-- its own address count as those of its pools do. And the pool's questions that have no row there yet:
-- one that waits for its check against the access rules.
-- Of the current workspace alone, each count: the API's role may run this, and for an address of
-- another workspace it answers 0 and 0 (the security check of pull request 1074).
create or replace function agent_pool_line(p_member uuid, out open integer, out waiting integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  select (select count(*) from agent_wakes k
           where k.workspace_id = app_workspace_id()
             and k.address_id = p_member and k.task and k.closed_at is null
             and k.state in ('due', 'called'))::integer,
         (select count(*) from agent_wakes k
           where k.workspace_id = app_workspace_id()
             and k.address_id = p_member and k.task and k.closed_at is null
             and k.state in ('new', 'waiting'))::integer
         + (select count(*) from agent_pool_tasks t
             where t.workspace_id = app_workspace_id() and t.member_id = p_member and t.state = 'at'
               and not exists (select 1 from agent_wakes k where k.message_id = t.message_id))::integer
$$;

-- How much a fixed address was used in the last 24 hours: 25 rows at most (agent_pool_use). Of the
-- current workspace alone, as agent_pool_line.
create or replace function agent_pool_used(p_member uuid, out tasks integer, out seconds integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(u.tasks), 0)::integer, coalesce(sum(u.seconds), 0)::integer
    from agent_pool_use u
   where u.workspace_id = app_workspace_id()
     and u.member_id = p_member and u.hour > now() - interval '24 hours'
$$;

-- Keeps agent_pool_use: a task's turn began, or ended. Only for an address that is a member of a pool,
-- which is one look into an index for any other. In the worker's pass and in the answer to a question
-- that had a row of calls, never in a send to an address without a webhook.
create or replace function agent_wake_pool_use() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from agent_pool_members m where m.member_id = new.address_id) then
    return null;
  end if;
  if old.opened_at is null and new.opened_at is not null then
    insert into agent_pool_use (member_id, hour, workspace_id, tasks)
    values (new.address_id, date_trunc('hour', now()), new.workspace_id, 1)
    on conflict (member_id, hour) do update set tasks = agent_pool_use.tasks + 1;
  end if;
  if old.closed_at is null and new.closed_at is not null and new.opened_at is not null then
    insert into agent_pool_use (member_id, hour, workspace_id, seconds)
    values (new.address_id, date_trunc('hour', now()), new.workspace_id,
            greatest(0, extract(epoch from new.closed_at - new.opened_at))::integer)
    on conflict (member_id, hour) do update set seconds = agent_pool_use.seconds + excluded.seconds;
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_wakes', 'agent_wakes_pool_use', $ddl$
create trigger agent_wakes_pool_use after update of opened_at, closed_at on agent_wakes
  for each row when (new.task and (new.opened_at is distinct from old.opened_at
                                   or new.closed_at is distinct from old.closed_at))
  execute function agent_wake_pool_use()
$ddl$);

-- THE ONE PLACE that says which member of a pool is handed a message from session `p_from`.
--
-- Only a member that session may write to directly (agent_may_write), and never that session itself: a
-- member that asks its own pool gets another one, as nobody answers their own question. Of those:
--   a note (`p_task` false) goes to the member that holds the newest open question of that session
--     to this pool: a follow-up reaches who works on the task. Also once the question holds no place
--     in the line any more (`done` in agent_pool_settle: its minutes are over, or the webhook went),
--     while its member took it and nobody answered it;
--   else one that can take a task now before one that cannot (agent_pool_takes);
--   then the shortest line: questions open and waiting together, so a member with nothing to do
--     comes first, and one that takes every question at once is not preferred over a shorter line;
--   then the fewest tasks in the last 24 hours, then the least time they ran (agent_pool_use);
--   then the oldest member.
-- `p_free`: only a member that can take a task now, for a task that moves on. `p_not`: members that
-- are left out, as a task that moves on cannot be written to one that has a question of its name.
-- `skip` says why the member that is named cannot take one, null when it can: the send then parks
-- the question.
--
-- One at a time for a pool, until the transaction ends: nine sends at once each see what the ones
-- before them wrote, and three members get three each. No row answers for a sender that may write to
-- none of the members: to that sender the pool is not there. Nor for a board, whoever signed in at it.
create or replace function agent_pool_pick(p_pool uuid, p_from uuid, p_task boolean, p_free boolean,
                                           p_not uuid[])
  returns table (member_id uuid, session_id uuid, skip text)
  language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id();
  v_holder uuid;
begin
  if app_board() then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('agent-pool:' || p_pool::text, 0));
  if not p_task then
    select t.member_id into v_holder
      from agent_pool_tasks t join agent_messages q on q.id = t.message_id
     where t.workspace_id = v_ws and t.pool_id = p_pool
       and (t.state = 'at'
            or (t.state = 'done' and q.state = 'delivered' and q.text_enc is not null))
       and t.member_id in (select m.member_id from agent_pool_members m where m.pool_id = p_pool)
       and q.from_id = p_from and q.answered_at is null
     order by q.created_at desc limit 1;
  end if;
  return query
    select m.member_id, a.session_id, c.skip
      from agent_pool_members m
      join agent_addresses a on a.id = m.member_id
      cross join lateral (select agent_pool_skip(m.pool_id, m.member_id) as skip) c
      cross join lateral agent_pool_line(m.member_id) l
      cross join lateral agent_pool_used(m.member_id) u
     where m.pool_id = p_pool and m.workspace_id = v_ws
       and a.session_id is not null and a.session_id <> p_from
       and agent_may_write(p_from, a.session_id)
       and (not p_free or c.skip is null)
       and not (m.member_id = any (coalesce(p_not, '{}')))
     order by m.member_id is not distinct from v_holder desc, c.skip is null desc,
              l.open + l.waiting, u.tasks, u.seconds, m.created_at, m.id
     limit 1;
end $$;

-- A question that waits with a member has to move on: it is not handed out and not called for any
-- more, and the worker gives it to another member, or back to this one. Only one that was not handed
-- out: what a member took is its own. The row of its call ends, `failed` after a call that failed.
create or replace function agent_pool_park(p_message uuid, p_why text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid;
begin
  update agent_pool_tasks t set state = 'move', why = p_why, updated_at = now()
   where t.message_id = p_message and t.state = 'at'
     and exists (select 1 from agent_messages m
                  where m.id = t.message_id and m.state in ('checking', 'ready')
                    and m.answered_at is null)
  returning t.workspace_id into v_ws;
  if v_ws is null then
    return false;
  end if;
  update agent_wakes k
     set state = case when k.state in ('new', 'waiting', 'due') then 'dropped' else k.state end,
         next_at = null, tell = null, closed_at = coalesce(k.closed_at, now()),
         closed_why = coalesce(k.closed_why, case when p_why = 'failing' then 'failed' else 'off' end)
   where k.message_id = p_message and (k.closed_at is null or k.state in ('new', 'waiting', 'due'));
  perform pg_notify('agent_wakes', v_ws::text);
  return true;
end $$;

-- Parks what waits with a member, in one pool or in all of its pools, and was not handed out.
create or replace function agent_pool_leave(p_pool uuid, p_member uuid, p_why text) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_message uuid;
  v_parked integer := 0;
begin
  for v_message in
    select t.message_id from agent_pool_tasks t
     where t.member_id = p_member and t.state = 'at' and (p_pool is null or t.pool_id = p_pool)
     order by t.message_id
  loop
    if agent_pool_park(v_message, p_why) then
      v_parked := v_parked + 1;
    end if;
  end loop;
  return v_parked;
end $$;

-- Called by agent_wakes_off (435-agent-webhooks.sql), before it drops what waited: the webhook of this
-- address went off or was removed. What its pools gave it moves on, and no asker of those is told that
-- the agent could not be woken: another member takes the question.
create or replace function agent_pool_off(p_address uuid) returns integer
  language sql security definer set search_path = public, pg_temp as $$
  select agent_pool_leave(null, p_address, 'webhook_off')
$$;

-- Called by agent_wake_result (435-agent-webhooks.sql) for a call that failed: the address gets no task
-- of a pool before the next try is due, 5 seconds after the first failure in a row, then 30 seconds,
-- 2 minutes and 10 minutes, the times between the tries of a call (WAKE_RETRY_SECONDS in wake.ts).
-- Answers whether the call was for a question of a pool: that one moves on at once and is not tried
-- here again, and so does what else its pools gave this member.
create or replace function agent_pool_failed(p_wake uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_address uuid;
  v_message uuid;
  v_pool boolean;
begin
  select k.address_id, k.message_id into v_address, v_message from agent_wakes k
   where k.workspace_id = app_workspace_id() and k.id = p_wake;
  update agent_pool_members m
     set fails = m.fails + 1,
         retry_at = now() + make_interval(secs => (array[5, 30, 120, 600])[least(m.fails + 1, 4)])
   where m.member_id = v_address;
  if not found then
    return false;
  end if;
  v_pool := exists (select 1 from agent_pool_tasks t
                     where t.message_id = v_message and t.member_id = v_address and t.state = 'at');
  perform agent_pool_leave(null, v_address, 'failing');
  return v_pool;
end $$;

-- Called by agent_wake_result for a call that was taken: the address takes tasks of its pools again.
create or replace function agent_pool_called(p_address uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update agent_pool_members m set fails = 0, retry_at = null
   where m.member_id = p_address and (m.fails > 0 or m.retry_at is not null);
  if found then
    perform pg_notify('agent_wakes', app_workspace_id()::text);
  end if;
end $$;

-- The send, right after it inserted a question for a member that agent_pool_pick named: notes which
-- pool it came through. Only for a question the caller's own person sent, to the session of a member
-- of that pool, and never for a board. When that member cannot take a task now, no member the sender
-- may write to can: the question is parked, and answers why.
create or replace function agent_pool_assign(p_message uuid, p_pool uuid) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_member uuid;
  v_skip text;
begin
  select m.member_id into v_member
    from agent_messages q
    join agent_addresses a on a.workspace_id = q.workspace_id and a.session_id = q.to_id
    join agent_pool_members m on m.pool_id = p_pool and m.member_id = a.id
   where q.workspace_id = v_ws and q.id = p_message and q.kind = 'question'
     and q.from_person_id = message_person();
  if app_board() or v_member is null then
    raise exception 'no question of the caller to a member of this pool' using errcode = 'OB403';
  end if;
  insert into agent_pool_tasks (message_id, workspace_id, pool_id, member_id)
  values (p_message, v_ws, p_pool, v_member);
  v_skip := agent_pool_skip(p_pool, v_member);
  if v_skip is not null then
    perform agent_pool_park(p_message, v_skip);
  end if;
  return v_skip;
end $$;

-- The worker, for the current workspace, before agent_wakes_settle: what is over, what was handed out
-- after all, and which questions have to move on because their member cannot have them. Answers how
-- many rows it changed.
create or replace function agent_pool_settle() returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_task record;
  v_why text;
  v_changed integer := 0;
  v_rows integer;
begin
  -- Over: answered, refused by the access rules, gone with its sessions, or its text is deleted, as
  -- after 30 days (427-agent-message-expire.sql). And one that was handed out and whose turn has
  -- ended: it holds no place in a line any more.
  update agent_pool_tasks t set state = 'done', updated_at = now()
   where t.workspace_id = v_ws and t.state in ('at', 'move')
     and (not exists (select 1 from agent_messages m
                       where m.id = t.message_id and m.answered_at is null and m.state <> 'refused'
                         and m.text_enc is not null)
          or (t.state = 'at'
              and exists (select 1 from agent_messages m
                           where m.id = t.message_id and m.state = 'delivered')
              and not exists (select 1 from agent_wakes k
                               where k.message_id = t.message_id and k.closed_at is null)));
  get diagnostics v_changed = row_count;

  -- Handed out while it was being parked: it is its member's.
  update agent_pool_tasks t set state = 'at', why = null, updated_at = now()
   where t.workspace_id = v_ws and t.state = 'move'
     and exists (select 1 from agent_messages m where m.id = t.message_id and m.state = 'delivered');
  get diagnostics v_rows = row_count;
  v_changed := v_changed + v_rows;

  -- Not handed out yet, and its member cannot have it: the member is gone or has another session,
  -- its sender may not write to it any more, or it cannot take a task now.
  for v_task in
    select t.message_id, t.pool_id, t.member_id, q.from_id, q.to_id, a.session_id,
           exists (select 1 from agent_pool_members m
                    where m.pool_id = t.pool_id and m.member_id = t.member_id) as member
      from agent_pool_tasks t
      join agent_messages q on q.id = t.message_id
      left join agent_addresses a on a.id = t.member_id
     where t.workspace_id = v_ws and t.state = 'at' and q.state in ('checking', 'ready')
     order by t.message_id
  loop
    v_why := case when not v_task.member or v_task.session_id is distinct from v_task.to_id then 'gone'
                  when not agent_may_write(v_task.from_id, v_task.to_id) then 'closed'
                  else agent_pool_skip(v_task.pool_id, v_task.member_id) end;
    if v_why is not null and agent_pool_park(v_task.message_id, v_why) then
      v_changed := v_changed + 1;
    end if;
  end loop;

  -- A parked question whose check against the access rules let it through meanwhile got a row of
  -- calls with that: nothing is called for it while it is parked.
  update agent_wakes k
     set state = 'dropped', next_at = null, tell = null, closed_at = coalesce(k.closed_at, now()),
         closed_why = coalesce(k.closed_why, 'off')
   where k.workspace_id = v_ws and k.state in ('new', 'waiting', 'due')
     and k.message_id in (select t.message_id from agent_pool_tasks t
                           where t.workspace_id = v_ws and t.state = 'move');
  get diagnostics v_rows = row_count;
  return v_changed + v_rows;
end $$;

-- The worker: a parked question goes back to the member it is written to, which can take a task
-- again. Its call starts anew, where its address has a webhook that is on.
create or replace function agent_pool_back(p_message uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  update agent_pool_tasks t set state = 'at', why = null, updated_at = now()
   where t.workspace_id = v_ws and t.message_id = p_message and t.state = 'move';
  if not found then
    return;
  end if;
  update agent_wakes k
     set state = 'new', place = null, tell = null, next_at = null, opened_at = null, closed_at = null,
         closed_why = null
   where k.workspace_id = v_ws and k.message_id = p_message;
  if not found then
    insert into agent_wakes (workspace_id, address_id, message_id, task)
    select q.workspace_id, a.id, q.id, true
      from agent_messages q
      join agent_addresses a on a.workspace_id = q.workspace_id and a.session_id = q.to_id
      join agent_webhooks h on h.address_id = a.id and h.enabled
     where q.workspace_id = v_ws and q.id = p_message and q.state = 'ready'
    on conflict do nothing;
  end if;
  perform pg_notify('agent_wakes', v_ws::text);
end $$;

-- The worker: a parked question went on as `p_new`, which the worker wrote to another member. The new
-- one has the task now. The first keeps its row and loses its text, so nothing of it stays with a
-- member that did not take it, and it counts as answered: nobody is asked about it any more.
create or replace function agent_pool_moved(p_old uuid, p_new uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  insert into agent_pool_tasks (message_id, workspace_id, pool_id, member_id, told_at)
  select n.id, t.workspace_id, t.pool_id, m.member_id, t.told_at
    from agent_pool_tasks t
    join agent_messages n on n.workspace_id = t.workspace_id and n.id = p_new
    join agent_addresses a on a.workspace_id = t.workspace_id and a.session_id = n.to_id
    join agent_pool_members m on m.pool_id = t.pool_id and m.member_id = a.id
   where t.workspace_id = v_ws and t.message_id = p_old and t.state = 'move';
  if not found then
    raise exception 'not a parked question, or not for a member of its pool' using errcode = 'OB403';
  end if;
  update agent_pool_tasks t set state = 'moved', moved_to = p_new, updated_at = now()
   where t.workspace_id = v_ws and t.message_id = p_old;
  update agent_messages q
     set state = 'delivered', text_enc = null, answered_at = coalesce(q.answered_at, now())
   where q.workspace_id = v_ws and q.id = p_old;
  -- The words it was found by go with its text, as for a text that an erasure rewrites (427).
  delete from agent_message_words w where w.workspace_id = v_ws and w.id = p_old;
end $$;

-- The worker: the asker of a parked question was told that no member can take it now.
create or replace function agent_pool_told(p_message uuid) returns void
  language sql security definer set search_path = public, pg_temp as $$
  update agent_pool_tasks t set told_at = now()
   where t.workspace_id = app_workspace_id() and t.message_id = p_message
$$;

-- The workspaces in which a pool has a question that is not over: the worker looks at those every
-- minute, as a member can take tasks again by time alone (busy until, the next try of its webhook).
-- Not one whose messages are off, or that is being deleted.
create or replace function agent_pool_pending() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select w.id from workspaces w
   where w.agent_messages and w.delete_requested_at is null
     and exists (select 1 from agent_pool_tasks t
                  where t.workspace_id = w.id and t.state in ('at', 'move'))
$$;

-- Every minute's run: the rows of questions that are over and older than 30 days go, as the rows of
-- calls do, and the hours of use that no pick reads any more. Ids and numbers alone. The ids are read
-- into an array first, as in agent_wakes_prune, so no more than p_limit go.
create or replace function agent_pool_prune(p_limit integer) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_gone integer;
begin
  delete from agent_pool_use u where u.hour < now() - interval '3 days';
  delete from agent_pool_tasks t
   where t.message_id = any (array(select o.message_id from agent_pool_tasks o
                                    where o.created_at < now() - interval '30 days'
                                      and o.state in ('done', 'moved')
                                    order by o.created_at limit p_limit
                                      for update skip locked));
  get diagnostics v_gone = row_count;
  return v_gone;
end $$;

-- Whose agents a principal's address counts as in a pool: the person who owns the agent, or a person
-- themselves. `team` for an agent of the workspace, which has no owner. No row's worth of answer
-- (both null) for anything else.
create or replace function agent_pool_kind(p_principal uuid, out owner_id uuid, out team boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select case when p.kind = 'agent' then p.owner_principal_id else p.id end,
         p.kind = 'agent' and p.owner_principal_id is null
    from principals p
   where p.id = p_principal and p.deleted_at is null
     and (p.kind <> 'agent' or p.workspace_id = app_workspace_id())
$$;

-- Whether the calling person may change and read a pool of the current workspace: the person whose
-- agents its members are, while they are a member of the workspace, or a workspace admin. A pool of
-- agents of the workspace is an admin's alone, as those agents are. It asks who signed in
-- (app_principal_id) and never whom a key acts as, so no agent's key passes (agent_address_right).
-- And no board, whoever signed in at it.
create or replace function agent_pool_right(p_pool uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select not app_board() and coalesce((
    select is_admin_person()
        or (p.owner_id = app_principal_id()
            and exists (select 1 from workspace_members w
                         where w.workspace_id = p.workspace_id and w.principal_id = app_principal_id()))
      from agent_pools p where p.id = p_pool and p.workspace_id = app_workspace_id()), false)
$$;

-- Takes a pool away: its name is remembered with the owner it had (agent_address_past), so only that
-- owner or a workspace admin makes a pool or names an agent so again. The questions it gave its
-- members stay with them, as messages to their own addresses.
--
-- WHAT IS PARKED goes back to the member it is written to, also to one that left the pool before and
-- whose questions did not move on yet: no other pass looks at it once the pool is gone, and its asker
-- may have been told that it waits. Its call starts anew, as a question to that address, with its own
-- tries. Where the address has no webhook that is on, the worker drops the row and tells whoever asked
-- that the agent could not be woken (agent_wakes_settle): so the row is made there too. One whose
-- member has no address any more ends as any question to an address that was taken away.
--
-- The pool's row and then its tasks are held before they are read, the tasks in the order
-- agent_pool_leave takes them. So whoever parks, moves or gives back one of them at this moment has
-- done it before they are read here, or finds the pool gone and changes nothing.
create or replace function agent_pool_free(p_pool uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid;
  v_name text;
  v_owner uuid;
begin
  select a.workspace_id, a.address, p.owner_id into v_ws, v_name, v_owner
    from agent_pools p join agent_addresses a on a.id = p.id where p.id = p_pool for update of p;
  if not found then
    return;
  end if;
  perform 1 from agent_pool_tasks t
    where t.pool_id = p_pool and t.state in ('at', 'move') order by t.message_id for update;
  insert into agent_wakes (workspace_id, address_id, message_id, task, created_at)
  select v_ws, a.id, q.id, true, q.created_at
    from agent_pool_tasks t
    join agent_messages q on q.workspace_id = v_ws and q.id = t.message_id
    join agent_addresses a on a.workspace_id = v_ws and a.session_id = q.to_id
   where t.pool_id = p_pool and t.state = 'move'
     and q.state = 'ready' and q.answered_at is null and q.text_enc is not null
  on conflict (message_id) where message_id is not null do update
    set state = 'new', place = null, tell = null, attempts = 0, next_at = null, opened_at = null,
        closed_at = null, closed_why = null;
  if found then
    perform pg_notify('agent_wakes', v_ws::text);
  end if;
  perform agent_address_hold(v_ws, v_name);
  insert into agent_address_past (workspace_id, address, owner_id)
  values (v_ws, v_name, v_owner)
  on conflict (workspace_id, address)
  do update set owner_id = excluded.owner_id, freed_at = now();
  delete from agent_addresses a where a.id = p_pool;
end $$;

-- Adds the fixed address of a principal to a pool of the current workspace, makes the pool with its
-- first member, and pauses or resumes a member (`p_paused`, null: as it is, false for a new one).
-- Answers the pool's id.
--
-- WHO MAY: whoever may name the member's address (agent_address_right: an agent's owner or a workspace
-- admin, a person themselves or an admin), and for a pool that is there, whoever may change it
-- (agent_pool_right): to anybody else its name is taken, as any address is. No key, and no board.
--
-- WHO FITS: all members of a pool are one person's own agents, or that person, or all are agents of
-- the workspace. Any other mix is refused (22023): a pool is one owner's, as an address is. That alone
-- opens nothing: agent_pool_pick still asks for each member whether the sender may write to it.
--
-- THE NAME follows the rule of a fixed address (agent_address_ok) and is unique among them (23505,
-- also for a name that is an agent's or a person's address, and for a pool that the caller may not
-- change). One that was another owner's is given by a workspace admin only (42939), as
-- set_agent_address has it.
--
-- 23503 for a principal without a fixed address. The lock order of 434-agent-addresses.sql holds: the
-- member's row of agent_addresses, then the lock on a name.
create or replace function set_agent_pool_member(p_pool text, p_principal uuid, p_paused boolean)
  returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_member uuid;
  v_owner uuid;
  v_team boolean;
  v_pool uuid;
  v_pool_owner uuid;
  v_was uuid;
  v_is_pool boolean;
begin
  if app_board() or not agent_address_right(p_principal) then
    raise exception 'the agent''s owner, the person themselves or a workspace admin only'
      using errcode = 'OB403';
  end if;
  if not coalesce((select w.agent_messages from workspaces w where w.id = v_ws), false) then
    raise exception 'agent messages are off' using errcode = 'OB403';
  end if;
  select a.id into v_member from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = p_principal for update;
  if v_member is null then
    raise exception 'no fixed address' using errcode = '23503';
  end if;
  select k.owner_id, k.team into v_owner, v_team from agent_pool_kind(p_principal) k;
  if v_team is null then
    raise exception 'no agent of this workspace and no person' using errcode = '22023';
  end if;

  perform agent_address_hold(v_ws, p_pool);
  select a.id, p.id is not null, p.owner_id into v_pool, v_is_pool, v_pool_owner
    from agent_addresses a left join agent_pools p on p.id = a.id
   where a.workspace_id = v_ws and a.address = p_pool for update of a;
  if v_pool is null then
    if not agent_address_ok(p_pool) then
      raise exception 'not a fixed address' using errcode = '22023';
    end if;
    select t.owner_id into v_was from agent_address_past t
     where t.workspace_id = v_ws and t.address = p_pool for update;
    if found and (v_team or v_was is distinct from v_owner) and not is_admin_person() then
      raise exception 'this address was another owner''s: a workspace admin only'
        using errcode = '42939';
    end if;
    insert into agent_addresses (workspace_id, address, principal_id, created_by)
    values (v_ws, p_pool, null, app_principal_id())
    returning id into v_pool;
    insert into agent_pools (id, workspace_id, owner_id, created_by)
    values (v_pool, v_ws, case when v_team then null else v_owner end, app_principal_id());
    delete from agent_address_past t where t.workspace_id = v_ws and t.address = p_pool;
  else
    -- The same answer for a name that is an agent's address and for a pool the caller may not
    -- change: the name is taken, and whoever has no right over a pool is not told that it is one.
    if not v_is_pool or not agent_pool_right(v_pool) then
      raise exception 'this address is taken' using errcode = '23505';
    end if;
    if v_team <> (v_pool_owner is null) or (not v_team and v_owner is distinct from v_pool_owner) then
      raise exception 'the members of a pool are one person''s agents, or all agents of the workspace'
        using errcode = '22023';
    end if;
  end if;

  insert into agent_pool_members (workspace_id, pool_id, member_id, paused_at, paused_by, added_by)
  values (v_ws, v_pool, v_member, case when p_paused then now() end,
          case when p_paused then app_principal_id() end, app_principal_id())
  on conflict (pool_id, member_id) do update
    set paused_at = case when p_paused is null then agent_pool_members.paused_at
                         when p_paused then coalesce(agent_pool_members.paused_at, now()) end,
        paused_by = case when p_paused is null then agent_pool_members.paused_by
                         when p_paused then coalesce(agent_pool_members.paused_by, app_principal_id()) end;
  if p_paused then
    perform agent_pool_leave(v_pool, v_member, 'paused');
  end if;
  -- A member more, or one that takes tasks again: a parked question may have somewhere to go.
  perform pg_notify('agent_wakes', v_ws::text);
  return v_pool;
end $$;

-- Takes a principal's address out of a pool. With its last member the pool goes, and its name is
-- remembered (agent_pool_free). Who may change the pool. What the pool gave the member and it did not
-- take yet moves on to the others; with no other member it stays the member's own. Answers 'member',
-- 'pool' when the pool went with it, and null for one that is no member.
create or replace function remove_agent_pool_member(p_pool text, p_principal uuid) returns text
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_pool uuid;
  v_member uuid;
begin
  select a.id into v_member from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = p_principal for update;
  perform agent_address_hold(v_ws, p_pool);
  select p.id into v_pool from agent_pools p join agent_addresses a on a.id = p.id
   where a.workspace_id = v_ws and a.address = p_pool for update of a;
  if v_pool is null or not agent_pool_right(v_pool) then
    -- The same answer for a pool that is not there and one the caller may not change.
    raise exception 'the owner of the pool''s agents or a workspace admin only'
      using errcode = 'OB403';
  end if;
  if v_member is null
     or not exists (select 1 from agent_pool_members m
                     where m.pool_id = v_pool and m.member_id = v_member) then
    return null;
  end if;
  if exists (select 1 from agent_pool_members m where m.pool_id = v_pool and m.member_id <> v_member) then
    perform agent_pool_leave(v_pool, v_member, 'gone');
    delete from agent_pool_members m where m.pool_id = v_pool and m.member_id = v_member;
    perform pg_notify('agent_wakes', v_ws::text);
    return 'member';
  end if;
  perform agent_pool_free(v_pool);
  return 'pool';
end $$;

-- A pool that lost its last member goes, however that member went: its address was taken away, its
-- agent was deleted or lost its last key, its owner left the workspace (434-agent-addresses.sql).
create or replace function agent_pool_emptied() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from agent_pool_members m where m.pool_id = old.pool_id) then
    perform agent_pool_free(old.pool_id);
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('agent_pool_members', 'agent_pool_members_emptied', $ddl$
create trigger agent_pool_members_emptied after delete on agent_pool_members
  for each row execute function agent_pool_emptied()
$ddl$);

-- An agent whose owner changes leaves the pools it does not fit any more: the members of a pool stay
-- one owner's. No function changes an agent's owner today; this holds the rule for one that will.
create or replace function agent_pool_owner_changed() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from agent_pool_members m
   using agent_addresses a, agent_pools p
   where a.principal_id = new.id and m.member_id = a.id and p.id = m.pool_id
     and (p.owner_id is distinct from new.owner_principal_id or new.kind <> 'agent');
  return null;
end $$;
select onebrain_deploy.trigger('principals', 'principals_agent_pool', $ddl$
create trigger principals_agent_pool after update of owner_principal_id, owner_kind on principals
  for each row when (new.owner_principal_id is distinct from old.owner_principal_id
                     or new.owner_kind is distinct from old.owner_kind)
  execute function agent_pool_owner_changed()
$ddl$);

-- The agent behind a fixed address says that it takes no task of its pools before a time: its limit
-- is reached. At most 24 hours ahead, so no member is out of its pool for longer than a day by one
-- word: it says so again when it is woken and still cannot work. A time that has passed, or null,
-- ends it. What its pools gave it and it did not take yet moves on. Answers the time that holds now,
-- null for none, and for a caller that is in no pool. No board says it for its person's own address:
-- it would take its person out of their pools.
create or replace function agent_pool_busy(p_until timestamptz) returns timestamptz
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_member uuid;
  v_until timestamptz := least(p_until, now() + interval '24 hours');
begin
  if app_board() then
    raise exception 'a board changes no pool' using errcode = 'OB403';
  end if;
  select a.id into v_member from agent_addresses a
   where a.workspace_id = v_ws and a.principal_id = app_principal_id();
  if v_until <= now() then
    v_until := null;
  end if;
  update agent_pool_members m set busy_until = v_until
   where m.workspace_id = v_ws and m.member_id = v_member and m.busy_until is distinct from v_until;
  if not found then
    return (select max(m.busy_until) from agent_pool_members m
             where m.workspace_id = v_ws and m.member_id = v_member);
  end if;
  if v_until is not null then
    perform agent_pool_leave(null, v_member, 'busy');
  end if;
  perform pg_notify('agent_wakes', v_ws::text);
  return v_until;
end $$;

-- The pools of the current workspace that the calling person may change, or the one of this name, a
-- row for each member: for the routes GET agent-pools and GET agent-pools/{pool}. Ids, times and
-- numbers; the names are read where they are shown.
create or replace function agent_pool_rows(p_pool text)
  returns table (pool_id uuid, pool text, owner_id uuid, created_at timestamptz, parked integer,
                 principal_id uuid, address text, paused_at timestamptz, busy_until timestamptz,
                 failing_since timestamptz, skip text, open integer, waiting integer,
                 tasks integer, seconds integer, added_at timestamptz)
  language sql stable security definer set search_path = public, pg_temp as $$
  select p.id, pa.address, p.owner_id, p.created_at,
         (select count(*) from agent_pool_tasks t
           where t.workspace_id = p.workspace_id and t.pool_id = p.id and t.state = 'move')::integer,
         a.principal_id, a.address, m.paused_at,
         case when m.busy_until > now() then m.busy_until end,
         (select h.failing_since from agent_webhooks h where h.address_id = a.id),
         agent_pool_skip(p.id, m.member_id), l.open, l.waiting, u.tasks, u.seconds, m.created_at
    from agent_pools p
    join agent_addresses pa on pa.id = p.id
    join agent_pool_members m on m.pool_id = p.id
    join agent_addresses a on a.id = m.member_id
    cross join lateral agent_pool_line(m.member_id) l
    cross join lateral agent_pool_used(m.member_id) u
   where p.workspace_id = app_workspace_id() and (p_pool is null or pa.address = p_pool)
     and agent_pool_right(p.id)
   order by pa.address, m.created_at, m.id
$$;

revoke execute on function agent_may_write(uuid, uuid), agent_stands_in(uuid), agent_pool_takes(uuid, uuid),
  agent_pool_skip(uuid, uuid), agent_pool_line(uuid), agent_pool_used(uuid), agent_wake_pool_use(),
  agent_pool_pick(uuid, uuid, boolean, boolean, uuid[]), agent_pool_park(uuid, text),
  agent_pool_leave(uuid, uuid, text), agent_pool_off(uuid), agent_pool_failed(uuid),
  agent_pool_called(uuid), agent_pool_assign(uuid, uuid), agent_pool_settle(), agent_pool_back(uuid),
  agent_pool_moved(uuid, uuid), agent_pool_told(uuid), agent_pool_pending(), agent_pool_prune(integer),
  agent_pool_kind(uuid), agent_pool_right(uuid), agent_pool_free(uuid),
  set_agent_pool_member(text, uuid, boolean), remove_agent_pool_member(text, uuid),
  agent_pool_emptied(), agent_pool_owner_changed(), agent_pool_busy(timestamptz),
  agent_pool_rows(text) from public;
grant execute on function agent_pool_skip(uuid, uuid), agent_pool_line(uuid),
  agent_pool_pick(uuid, uuid, boolean, boolean, uuid[]), agent_pool_assign(uuid, uuid),
  agent_pool_right(uuid), set_agent_pool_member(text, uuid, boolean),
  remove_agent_pool_member(text, uuid), agent_pool_busy(timestamptz), agent_pool_rows(text)
  to onebrain_app;
-- agent_pool_skip and agent_may_write for the worker: which parked questions have a member that takes
-- a task now and that their sender may write to (movePoolTasks). And which agent a question goes on to that
-- nobody answered (tellOverdue).
grant execute on function agent_pool_skip(uuid, uuid), agent_may_write(uuid, uuid), agent_stands_in(uuid),
  agent_pool_pick(uuid, uuid, boolean, boolean, uuid[]), agent_pool_settle(),
  agent_pool_back(uuid), agent_pool_moved(uuid, uuid), agent_pool_told(uuid), agent_pool_pending(),
  agent_pool_prune(integer) to onebrain_worker;

select onebrain_deploy.row_security('agent_pools');
select onebrain_deploy.row_security('agent_pool_members');
select onebrain_deploy.row_security('agent_pool_tasks');
select onebrain_deploy.row_security('agent_pool_use');

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on agent_pools, agent_pool_members, agent_pool_tasks, agent_pool_use
  from onebrain_app, onebrain_worker, onebrain_loop;

-- A caller reads a member only where it sees the session behind that member's address, which the row
-- policy of agent_sessions decides (agent_sessions_app): the member of a pool whose keys are all for
-- one folder shows to its own person's agents alone, as its own address does. And a pool only where
-- it reads a member of it. So find, and the send that looks a pool up by its name, tell nobody of a
-- member that is hidden from them, nor of a pool that has no other: to them it is not there. And
-- nothing to a board (A BOARD HAS NO POOL).
select onebrain_deploy.policy('agent_pool_members', 'agent_pool_members_app', $ddl$
create policy agent_pool_members_app on agent_pool_members for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and not (select app_board())
         and exists (select 1 from agent_addresses a join agent_sessions s on s.id = a.session_id
                      where a.id = agent_pool_members.member_id))
$ddl$);
select onebrain_deploy.policy('agent_pools', 'agent_pools_app', $ddl$
create policy agent_pools_app on agent_pools for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and not (select app_board())
         and exists (select 1 from agent_pool_members m where m.pool_id = agent_pools.id))
$ddl$);
-- Which message went through which pool, ids alone, as the rows of calls are (agent_wakes_app). The
-- API reads it for a message it hands out: whether it is parked, and which pool an answer is from.
-- For a board too, or it would be handed a question that is on its way to another member.
select onebrain_deploy.policy('agent_pool_tasks', 'agent_pool_tasks_app', $ddl$
create policy agent_pool_tasks_app on agent_pool_tasks for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
-- No grant on the hours of use: agent_pool_rows reads them for who may change the pool.
select onebrain_deploy.policy('agent_pool_use', 'agent_pool_use_app', $ddl$
create policy agent_pool_use_app on agent_pool_use for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on agent_pools, agent_pool_members, agent_pool_tasks to onebrain_app;

select onebrain_deploy.policy('agent_pools', 'agent_pools_worker', $ddl$
create policy agent_pools_worker on agent_pools for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_pool_members', 'agent_pool_members_worker', $ddl$
create policy agent_pool_members_worker on agent_pool_members for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('agent_pool_tasks', 'agent_pool_tasks_worker', $ddl$
create policy agent_pool_tasks_worker on agent_pool_tasks for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on agent_pools, agent_pool_members, agent_pool_tasks to onebrain_worker;
