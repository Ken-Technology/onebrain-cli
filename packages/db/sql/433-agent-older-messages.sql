-- DEV-34665: the messages from before an access rule are judged by it (packages/domain/src/messages/older.ts).
-- Until then nobody outside of their talk reads them (agent_messages_app, 421-agent-talks.sql). Here is which
-- they are, and which workspaces have any. Safe to run again.
--
-- BEFORE THE DEPLOY, where agent_messages has over 100,000 rows (select reltuples from pg_class where relname =
-- 'agent_messages'): this folder runs inside one transaction on every migrate, so its four indexes on that table
-- cannot be built concurrently here. onebrain_deploy.index refuses to build them on a table of that size, and
-- the deploy stops. So run these first, with the admin connection, each
-- outside a transaction, then deploy. Reads and writes go on while they build, but a build waits for every
-- older open transaction, so not during a backup. The first statement is the column of migration 0058, which
-- the indexes name: it rewrites nothing (4 ms at 150,000 rows), and the migration skips it when it is there.
--   alter table agent_messages add column if not exists access_unsure_at timestamptz;
--   create index concurrently if not exists agent_messages_unjudged_idx on agent_messages (workspace_id, created_at desc, id desc)
--     where text_enc is not null and access_unsure_at is null and access_keys is null and access_checked_at is null;
--   create index concurrently if not exists agent_messages_judged_idx on agent_messages (workspace_id, access_checked_at, created_at, id)
--     where text_enc is not null and access_unsure_at is null and access_checked_at is not null;
--   create index concurrently if not exists agent_messages_unsure_idx on agent_messages (workspace_id, access_unsure_at, id)
--     where text_enc is not null and access_unsure_at is not null;
--   create index concurrently if not exists agent_messages_held_idx on agent_messages (workspace_id, access_checked_at, id)
--     where text_enc is not null and access_unsure_at is null and access_checked_at is not null
--           and (from_person_id = any (access_keys) or (kind = 'notice' and access_keys is not null));
-- And this one only where agent_jobs has over 100,000 rows too:
--   create index concurrently if not exists agent_jobs_checked_idx on agent_jobs (workspace_id, access_checked_at);
-- Then check that each answers true, whatever the command said:
--   select c.relname, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid
--    where c.relname in ('agent_messages_unjudged_idx', 'agent_messages_judged_idx', 'agent_messages_unsure_idx',
--                        'agent_messages_held_idx', 'agent_jobs_checked_idx');
-- A concurrent build that fails leaves an invalid index, which the planner ignores and onebrain_deploy.index
-- refuses, and running its statement again only skips it with a notice: drop it (drop index concurrently
-- <name>;) and build it again. A deploy without them stops at the first one and names its statement: nothing of
-- this folder is applied then, the column is, and the old code goes on running.
-- packages/domain/test/messages/older-plans.test.ts holds the refusal and what each look reads.

-- One that nobody could tell about stays as it is, with its two people alone, who have read it long ago: no key of a
-- person is written, which would take it from its receiver. access_unsure_at says that the rules of that time were
-- asked, so nobody pays for it again until one is switched on or removed.
grant update (access_unsure_at) on agent_messages to onebrain_worker;

-- INDEX DESIGN
-- Each look asks for the first row in the order of its index, and not whether there is one below a time: how many
-- are, Postgres can only guess (a third of all), and then it reads the whole table for the one that is not there.
-- A message is in one of the first three.
--
-- Those of nobody, newest first. Without the ones that were sent under a rule and that nobody judged: those have a
-- key, and are the minute's check's (agent_messages_unchecked_idx, 425-agent-message-access.sql), so none is asked
-- about twice.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_unjudged_idx on agent_messages (workspace_id, created_at desc, id desc)
  where text_enc is not null and access_unsure_at is null and access_keys is null and access_checked_at is null
$ddl$);
-- Those that were judged, by when.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_judged_idx on agent_messages (workspace_id, access_checked_at, created_at, id)
  where text_enc is not null and access_unsure_at is null and access_checked_at is not null
$ddl$);
-- Those nobody could tell about, by when.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_unsure_idx on agent_messages (workspace_id, access_unsure_at, id)
  where text_enc is not null and access_unsure_at is not null
$ddl$);
-- Of the judged ones those with a person's key: it was sent under a rule and nobody could tell, or its text did not
-- open. There are few. A notice can have the key of a team agent, which is neither of its two people.
select onebrain_deploy.index($ddl$
create index if not exists agent_messages_held_idx on agent_messages (workspace_id, access_checked_at, id)
  where text_enc is not null and access_unsure_at is null and access_checked_at is not null
        and (from_person_id = any (access_keys) or (kind = 'notice' and access_keys is not null))
$ddl$);
-- INDEX DESIGN END

-- The jobs by since when their numbers for everybody are right, for the minute's look (message_checks_older): the
-- one that was settled or counted longest ago is its first row, and one with no time its last. Without it
-- that look read every job of a workspace each minute once a rule was on or one was removed: 299 pages with a
-- rule on and 5,830 to 11,756 after a removal at 20,000 jobs, and fewer than 100 now.
select onebrain_deploy.index($ddl$
create index if not exists agent_jobs_checked_idx on agent_jobs (workspace_id, access_checked_at)
$ddl$);

-- What the rules of a workspace say of its older messages. `since`: the newest one that is on, as
-- agent_rules_since(), and `newest` its id. `earlier`: the one switched on before it. `gone`: when the last one
-- that was on was removed. `applying`: one is on whose job still looks at old memories, which go first.
create or replace function agent_rule_times(p_workspace uuid)
  returns table (since timestamptz, newest uuid, earlier timestamptz, gone timestamptz, applying boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select (array_agg(r.activated_at order by r.activated_at desc) filter (where r.state = 'active'))[1],
         (array_agg(r.id order by r.activated_at desc) filter (where r.state = 'active'))[1],
         (array_agg(r.activated_at order by r.activated_at desc) filter (where r.state = 'active'))[2],
         max(r.removed_at) filter (where r.state = 'removed' and r.activated_at is not null),
         coalesce(bool_or(r.state = 'active' and r.applied_at is null), false)
    from access_rules r where r.workspace_id = p_workspace
$$;

-- Whether message `m` has a key that is no rule's, so a person's or a team agent's.
create or replace function agent_message_held(m agent_messages) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from unnest(m.access_keys) k
                  where not exists (select 1 from access_rules r where r.workspace_id = m.workspace_id and r.id = k))
$$;

-- Whether message `m` waits for the rules of now: it was sent while none was on, or judged before the newest one, or
-- nobody could tell and a rule was switched on or removed since: the one that is gone may have been the one in doubt.
-- agent_messages_older() and olderPage (older.ts) ask the same, each with the index of its part.
create or replace function agent_message_older(m agent_messages, p_since timestamptz, p_gone timestamptz) returns boolean
  language sql stable as $$
  select m.text_enc is not null and m.state <> 'checking'
     and case when m.access_unsure_at is not null then p_since is not null and m.access_unsure_at < greatest(p_since, p_gone)
              when m.access_checked_at is null then m.access_keys is null and p_since is not null
              else coalesce(m.access_checked_at < p_since, false)
                   or (coalesce(m.access_checked_at < p_gone, false) and agent_message_held(m)) end
$$;

-- Whether a workspace has any. Four looks, each at the first row of its index.
create or replace function agent_messages_older(p_workspace uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select (t.since is not null and coalesce((
            select true from agent_messages m
             where m.workspace_id = p_workspace and m.text_enc is not null and m.access_unsure_at is null
               and m.access_keys is null and m.access_checked_at is null and m.state <> 'checking'
             order by m.created_at desc, m.id desc limit 1), false))
      or coalesce(t.since > (
            select m.access_checked_at from agent_messages m
             where m.workspace_id = p_workspace and m.text_enc is not null and m.access_unsure_at is null
               and m.access_checked_at is not null
             order by m.access_checked_at, m.created_at, m.id limit 1), false)
      or (t.since is not null and coalesce(greatest(t.since, t.gone) > (
            select m.access_unsure_at from agent_messages m
             where m.workspace_id = p_workspace and m.text_enc is not null and m.access_unsure_at is not null
             order by m.access_unsure_at, m.id limit 1), false))
      or (t.gone is not null and coalesce((
            select true from agent_messages m
             where m.workspace_id = p_workspace and m.text_enc is not null and m.access_unsure_at is null
               and m.access_checked_at is not null and m.access_checked_at < t.gone
               and (m.from_person_id = any (m.access_keys) or (m.kind = 'notice' and m.access_keys is not null))
               and agent_message_held(m)
             order by m.access_checked_at, m.id limit 1), false))
    from agent_rule_times(p_workspace) t
$$;

-- The same for the caller's own workspace, for the message board: whether older messages are still looked at.
-- It says nothing of what any of them is, whose, or how many.
create or replace function agent_older_wait() returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select agent_messages_older(app_workspace_id())
$$;

-- The jobs whose numbers for everybody were not counted since a rule was removed (agent_jobs.open_*). What was
-- hidden is there again at once, but it was counted out when its job was judged, and a verdict that came before
-- that counted nothing. `p_since`, `p_gone`: agent_rule_times(). With a rule on, one that waits for its verdicts is
-- counted then (open_agent_jobs, 428-agent-summaries.sql). One with no time was made with no rule on: only one that
-- is no younger than the removal can have missed any. One that begins after a removal has that removal's time
-- from its first message on (count_agent_message, 421-agent-talks.sql), so once the older ones are counted
-- none is left without a time, and the minute's look below finds that out by one row of agent_jobs_checked_idx.
create or replace function agent_jobs_uncounted(p_workspace uuid, p_since timestamptz, p_gone timestamptz) returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select j.id from agent_jobs j
   where j.workspace_id = p_workspace and j.access_checked_at < p_gone and (p_since is null or j.access_checked_at >= p_since)
  union all
  select j.id from agent_jobs j join agent_sessions s on s.id = j.id
   where j.workspace_id = p_workspace and p_since is null and j.access_checked_at is null and s.started_at < p_gone
$$;

-- DEV-36092: the first `p_limit` of them, and no more read than those. The function above answers all of them
-- to whoever asks for a few: a definer is not written into the statement that calls it, so `limit` there only
-- throws away what was read already, 20,000 ids for each 20 that were counted. Here each half stops at its
-- last row: those with a time in the order of agent_jobs_checked_idx, the one counted longest ago first, and
-- then those with none, each with its own session. A change to the function above changes this one in the same
-- pull request: packages/domain/test/messages/older-plans.test.ts fails when they name different jobs.
create or replace function agent_jobs_uncounted(p_workspace uuid, p_since timestamptz, p_gone timestamptz, p_limit integer)
  returns setof uuid
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_found integer;
begin
  return query
    select j.id from agent_jobs j
     where j.workspace_id = p_workspace and j.access_checked_at < p_gone and (p_since is null or j.access_checked_at >= p_since)
     order by j.access_checked_at limit p_limit;
  get diagnostics v_found = row_count;
  if p_since is null and v_found < p_limit then
    return query
      select j.id from agent_jobs j
       where j.workspace_id = p_workspace and j.access_checked_at is null
         and (select s.started_at from agent_sessions s where s.id = j.id) < p_gone
       limit p_limit - v_found;
  end if;
end $$;

-- Counts `p_limit` of them, and answers how many there were. Whoever calls it holds the rules, so none is switched
-- on or removed meanwhile, and calls it with a few at a time: it holds the lock of the workspace's log, as a send
-- does while it counts. Its time is that of the removal, which is before every rule that comes later.
create or replace function recount_agent_jobs(p_limit integer) returns integer
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); v_times record; v_jobs uuid[]; v_job uuid;
begin
  select * into v_times from agent_rule_times(v_ws);
  if v_times.gone is null then return 0; end if;
  v_jobs := array(select id from agent_jobs_uncounted(v_ws, v_times.since, v_times.gone, p_limit) id);
  if v_jobs = '{}' then return 0; end if;
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  for v_job in select unnest(v_jobs) order by 1 loop
    update agent_jobs j
       set (open_messages, open_notes, open_last_at, open_last_note_at) = (
             select o.messages, o.notes, o.last_at, o.last_note_at from agent_job_open(v_job, v_ws, v_times.since) o),
           access_checked_at = v_times.gone
     where j.id = v_job and j.workspace_id = v_ws;
  end loop;
  return cardinality(v_jobs);
end $$;

-- The workspaces the minute's job sends to the check: older messages wait, or are judged and what was written
-- about their jobs is not shown again yet (settleBoardNames), or a rule is gone and their jobs are not counted
-- since: a worker can stop between the two. Not while a rule
-- is still being applied, as old memories go first: its job sends them on when it is done. Crosses workspaces, so a
-- definer that does this one thing, as message_checks_waiting (425). Ids only.
create or replace function message_checks_older() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select w.id
    from workspaces w cross join lateral agent_rule_times(w.id) t
   where w.agent_messages and w.delete_requested_at is null and not t.applying
     and (t.since is not null or t.gone is not null)
     and exists (select 1 from workspace_keys k where k.workspace_id = w.id and k.state = 'active')
     and (agent_messages_older(w.id)
          -- Two looks at the jobs, at the two ends of agent_jobs_checked_idx, and never whether there is one below
          -- a time or with none: with no such job Postgres reads them all for that, when its statistics are from
          -- before they were settled (INDEX DESIGN above). At its start is the job that was settled or counted
          -- longest ago: before the newest rule, or before the last removal.
          or coalesce((select j.access_checked_at from agent_jobs j where j.workspace_id = w.id
                        order by j.access_checked_at limit 1) < greatest(t.since, t.gone), false)
          -- At its end is one with no time, when there is any. Under a rule it is not settled. With no rule on
          -- it is not counted since the removal when it began before that (agent_jobs_uncounted): only then
          -- are those with no time read, with their sessions. `case`: in this order.
          or case when coalesce((select j.access_checked_at is null from agent_jobs j where j.workspace_id = w.id
                                  order by j.access_checked_at desc limit 1), false)
                  then t.since is not null or exists (select 1 from agent_jobs_uncounted(w.id, null, t.gone))
                  else false end)
   order by 1
$$;

-- ONCE, for the jobs made before a send wrote the time of the last removal (count_agent_message): one with no
-- time that began after that removal, in a workspace with no rule on. Nothing is to count again for it, as for
-- one that begins now, but the minute's look read all of them, and their sessions, to find that out each time.
-- None is due for a summary by it (agent_jobs_opened, 428-agent-summaries.sql): that would be a call to the model
-- for each. Safe to run again: it finds none then. One that began before the removal keeps no time, and is counted.
update agent_jobs j set access_checked_at = t.gone
  from workspaces w cross join lateral agent_rule_times(w.id) t, agent_sessions s
 where j.workspace_id = w.id and t.since is null and t.gone is not null
   and j.access_checked_at is null and s.id = j.id and s.started_at >= t.gone;

revoke execute on function agent_rule_times(uuid), agent_message_held(agent_messages),
  agent_message_older(agent_messages, timestamptz, timestamptz), agent_messages_older(uuid), agent_older_wait(),
  agent_jobs_uncounted(uuid, timestamptz, timestamptz), agent_jobs_uncounted(uuid, timestamptz, timestamptz, integer),
  recount_agent_jobs(integer), message_checks_older() from public;
grant execute on function agent_rule_times(uuid), agent_message_held(agent_messages),
  agent_message_older(agent_messages, timestamptz, timestamptz), recount_agent_jobs(integer), message_checks_older() to onebrain_worker;
grant execute on function agent_older_wait() to onebrain_app;
