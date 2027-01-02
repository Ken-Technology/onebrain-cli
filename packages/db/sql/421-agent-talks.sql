-- DEV-33731: talks. Which talk a message belongs to, and what the board counts, are settled inside the
-- send. Three definers do it, so the API's role reads these tables and never writes them. Safe to run again.
--
-- audience_id says who may read a row: the workspace's own id is every member, a person's id is that
-- person alone (a session in it is private or limited). A null is nobody but the two people in it.
-- The stems in agent_message_words are readable text, as chunks.search is (docs/encryption.md).

-- Since when the newest access rule holds, null without one. A message to one's own agent goes out
-- unchecked, so others read a row only once it was checked after this moment. Fails closed: with a
-- new rule every older row hides until it is judged (433-agent-older-messages.sql). plpgsql, for the same reason as message_person().
create or replace function agent_rules_since() returns timestamptz
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return (select max(activated_at) from access_rules where workspace_id = app_workspace_id() and state = 'active');
end $$;

-- What a text on the board is found by, for a message and for a summary alike. Both lists are made in one
-- place, wordsAndNames in packages/domain/src/messages/stems.ts: words, of which only the stems are kept,
-- and names with a mark or a digit in them, which are kept as they are.
create or replace function agent_message_stems(p_words text, p_names text[]) returns tsvector
  language sql immutable as $$
  select strip(to_tsvector('english', p_words)) || array_to_tsvector(p_names)
$$;

-- Who may read a row of agent_message_words, as words in its stems, so the word index leaves out what
-- the reader may not see, and what another workspace wrote, instead of reading each row to find out.
-- ' to <workspace>' when every member may. Else ' to <person>' for the people in it, and ' to <key>' for
-- one of its keys: a reader holds all of them, so the first is enough to look for. A message that is not
-- judged while a rule holds has no key: its people alone. A person who is the audience counts as one of
-- its people: a notice about a session that turned private is that session's person's too
-- (agent_may_read). No word of a text looks like one, and no start of a word that somebody types finds
-- one: they begin with a space. A definer, as agent_rules_since is, but for the row's own workspace:
-- whoever writes a row may have set none.
create or replace function agent_message_readers(p_workspace uuid, p_audience uuid, p_people uuid[],
                                                 p_keys uuid[], p_checked_at timestamptz) returns tsvector
  language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_since timestamptz := (select max(r.activated_at) from access_rules r where r.workspace_id = p_workspace and r.state = 'active');
  v_open boolean := coalesce(p_audience = p_workspace, false) and coalesce(p_checked_at >= v_since, v_since is null);
begin
  if v_open and coalesce(cardinality(p_keys), 0) = 0 then return array_to_tsvector(array[' to ' || p_workspace]); end if;
  return array_to_tsvector(array_remove(
    array[case when v_open then ' to ' || p_keys[1] end, case when p_audience <> p_workspace then ' to ' || p_audience end]
      || array(select ' to ' || person from unnest(p_people) person), null));
end $$;

-- These words and the columns audience_id, person_ids, access_keys and access_checked_at belong
-- together. So whoever writes the columns writes the words with the same statement, by this trigger,
-- and cannot forget them. The columns decide: a word that is out of date can hide a row, never show one.
create or replace function agent_message_words_readers() returns trigger
  language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    new.stems := ts_delete(new.stems, array(select w.lexeme from unnest(new.stems) w where w.lexeme like ' to %'));
  end if;
  new.stems := new.stems || agent_message_readers(new.workspace_id, new.audience_id, new.person_ids, new.access_keys, new.access_checked_at);
  return new;
end $$;
select onebrain_deploy.trigger('agent_message_words', 'agent_message_words_readers', $ddl$
create trigger agent_message_words_readers
  before insert or update of workspace_id, audience_id, person_ids, access_keys, access_checked_at, stems
  on agent_message_words for each row execute function agent_message_words_readers()
$ddl$);

-- What this person with these keys may open of them, to ask the word index for `stems @@ (query && this)`.
-- Null, which finds nothing, without a person.
create or replace function agent_message_reader_query(p_person uuid, p_keys uuid[]) returns tsquery
  language sql stable set search_path = public, pg_temp as $$
  select string_agg(''' to ' || k || '''', ' | ')::tsquery from unnest(p_keys || p_person || app_workspace_id()) k
   where p_person is not null
$$;

-- Which talks a job and a person are in, in the order the board shows them, to find them by either: under
-- row-level security `job_ids @>` uses no index, as it is not leakproof. The functions below settle a talk,
-- and whoever writes one writes these rows with the same statement, by these triggers. A talk never loses a
-- job. Who wrote in it themselves and has no agent there gets a row without a job.
--
-- `shelf` to `access_checked_at` are the talk's. `shut` says that the talk's own row has to be asked who may
-- read it. The others a list shows without it. The `seen_` columns are what the row's person knows, for a
-- talk they do not read whole: the newest message they may read, and the state it left the talk in. One that
-- is hidden from them changes neither, so nothing on their board tells that it came.

-- The keys this person holds, as readable_access_keys (377-agent-person-keys.sql) says it of the caller: their
-- own, each agent's of the workspace that acts for them, every removed rule's, and each active one's that
-- admits them. A change to that one changes this one in the same pull request.
create or replace function agent_person_keys(p_workspace uuid, p_person uuid) returns uuid[]
  language sql stable security definer set search_path = public, pg_temp as $$
  select array[p_person]
      || array(select a.id from principals a
                where a.workspace_id = p_workspace and a.kind = 'agent' and a.person_principal_id = p_person)
      || array(select r.id from access_rules r
                where r.workspace_id = p_workspace
                  and (r.state = 'removed'
                       or r.state = 'active'
                          and (p_person = any (r.principal_ids)
                               or exists (select 1 from group_members g
                                           where g.workspace_id = r.workspace_id and g.group_id = any (r.group_ids)
                                             and g.principal_id = p_person))))
$$;
-- Whether this person, who holds these keys, may read a message that was sent, as the policy of agent_messages
-- says it of the caller. `p_since`: the newest rule. A notice is also its audience's: one about a session that
-- turned private since went to somebody else's agent, and stays with the person of that session
-- (agent_session_hidden, 428-agent-summaries.sql).
create or replace function agent_may_read(m agent_messages, p_person uuid, p_keys uuid[], p_since timestamptz) returns boolean
  language sql stable as $$
  select m.from_person_id = p_person
      or ((m.to_person_id = p_person
           or (m.kind = 'notice' and coalesce(m.audience_id = p_person, false))
           or (coalesce(m.audience_id = m.workspace_id, false) and (p_since is null or coalesce(m.access_checked_at >= p_since, false))))
          and (m.access_keys is null or m.access_keys <@ p_keys))
$$;
-- The newest message of a talk that this person may read. It reads from the newest on, and stops at the first.
create or replace function agent_talk_seen(p_talk uuid, p_workspace uuid, p_person uuid, p_since timestamptz)
  returns table (at timestamptz, own boolean, keys uuid[]) language sql stable as $$
  select n.created_at, p_person in (n.from_person_id, n.to_person_id), n.access_keys from agent_messages n
   where n.talk_id = p_talk and n.state in ('ready', 'delivered')
     and agent_may_read(n, p_person, agent_person_keys(p_workspace, p_person), p_since)
   order by n.created_at desc, n.id desc limit 1
$$;
-- The same for keys that were read before: where it is asked of many talks, a person's keys are read once
-- and not at each message (DEV-36092). A change to the one above changes this one.
create or replace function agent_talk_seen_with(p_talk uuid, p_person uuid, p_keys uuid[], p_since timestamptz)
  returns table (at timestamptz, own boolean, keys uuid[]) language sql stable as $$
  select n.created_at, p_person in (n.from_person_id, n.to_person_id), n.access_keys from agent_messages n
   where n.talk_id = p_talk and n.state in ('ready', 'delivered')
     and agent_may_read(n, p_person, p_keys, p_since)
   order by n.created_at desc, n.id desc limit 1
$$;
-- The jobs of a talk, and the people in it that none of them belongs to.
create or replace function agent_talk_links(t agent_talks) returns table (job_id uuid, person_id uuid)
  language sql stable as $$
  select j.id, s.person_id from (select distinct unnest(t.job_ids)) j (id) left join agent_sessions s on s.id = j.id
  union all
  select null, p.id from (select distinct unnest(t.person_ids)) p (id)
   where not exists (select 1 from agent_sessions s where s.id = any (t.job_ids) and s.person_id = p.id)
$$;
create or replace function agent_talk_shelf(p_state text, p_crosses boolean) returns text language sql immutable as $$
  select case when p_state = 'waiting' then 'waiting' when p_crosses then 'between' else 'inside' end
$$;
create or replace function agent_talk_shut(t agent_talks) returns boolean language sql immutable as $$
  select t.audience_id <> t.workspace_id or t.access_keys is not null
$$;
-- What the rows of a talk say from now on. Also called where a message was judged and its talk stayed as it is.
--
-- A person's state follows the talk's while its newest message is one they may read, and when it needs them:
-- that has to reach them. Else it stays as they know it. It also ends when the talk needs them no more,
-- whoever settled that: nobody is asked for what is done. `seen_state_at` never tells the time of a hidden
-- message: a state that changed while they did not know is as old as the message that lets them know. Who
-- may read all of a talk is shown its own columns, so for them the two are the same again.
--
-- It runs in every send. With one plan that is kept, and the functions above written into it, which one
-- with a search_path of its own is not.
create or replace function settle_agent_talk_jobs(k agent_talks) returns void
  language plpgsql security definer set search_path = public, pg_temp set plan_cache_mode = force_generic_plan as $$
declare
  v_since timestamptz := (select max(r.activated_at) from access_rules r where r.workspace_id = k.workspace_id and r.state = 'active');
  v_needs uuid := case when k.state = 'needs' then k.needs_person_id end;
  v_judged boolean := k.audience_id = k.workspace_id and coalesce(k.access_checked_at >= v_since, v_since is null);
  v_last timestamptz;
begin
  select max(m.created_at) into v_last from agent_messages m where m.talk_id = k.id and m.state in ('ready', 'delivered');
  update agent_talk_jobs l
     set shelf = agent_talk_shelf(k.state, k.crosses), needs_person_id = v_needs, last_at = k.last_at, shut = agent_talk_shut(k),
         access_checked_at = k.access_checked_at,
         (seen_at, seen_own, seen_keys, seen_state, seen_state_at, seen_shelf) = (
           select s.at, coalesce(s.own, true), s.keys, n.state, n.state_at, agent_talk_shelf(n.state, k.crosses)
             from (select 1) one
                  left join lateral agent_talk_seen(k.id, k.workspace_id, l.person_id, v_since) s on true
                  cross join lateral (select v_last is null or coalesce(s.at >= v_last, false) as knows,
                                             v_judged and (k.access_keys is null or k.access_keys <@ agent_person_keys(k.workspace_id, l.person_id)) as whole) w
                  cross join lateral (
                    select k.state, case when w.whole or v_last is null then k.state_at
                                         when k.state = l.seen_state then l.seen_state_at
                                         else greatest(k.state_at, s.at) end as state_at
                     where w.knows or v_needs = l.person_id
                    union all
                    select case when l.seen_state = 'needs' and l.needs_person_id = l.person_id then 'open' else l.seen_state end, l.seen_state_at
                     where (w.knows or v_needs = l.person_id) is not true) n)
   where l.talk_id = k.id;
end $$;
create or replace function agent_talks_jobs() returns trigger
  language plpgsql security definer set search_path = public, pg_temp set plan_cache_mode = force_generic_plan as $$
declare
  v_since timestamptz;
begin
  if tg_op = 'UPDATE' and old.messages > 0 then
    perform settle_agent_talk_jobs(new);
    if new.job_ids = old.job_ids and new.person_ids = old.person_ids then return null; end if;
  end if;
  v_since := (select max(r.activated_at) from access_rules r where r.workspace_id = new.workspace_id and r.state = 'active');
  -- Who comes into a talk that began without them learns nothing of when it did (seen_state_at, as above).
  insert into agent_talk_jobs (talk_id, job_id, workspace_id, person_id, shelf, needs_person_id, last_at, shut, access_checked_at,
                               seen_at, seen_own, seen_keys, seen_state, seen_state_at, seen_shelf)
  select new.id, l.job_id, new.workspace_id, l.person_id, agent_talk_shelf(new.state, new.crosses),
         case when new.state = 'needs' then new.needs_person_id end, new.last_at, agent_talk_shut(new), new.access_checked_at,
         s.at, coalesce(s.own, true), s.keys, new.state,
         case when new.audience_id = new.workspace_id and coalesce(new.access_checked_at >= v_since, v_since is null)
                   and (new.access_keys is null or new.access_keys <@ agent_person_keys(new.workspace_id, l.person_id))
              then new.state_at else greatest(new.state_at, s.at) end,
         agent_talk_shelf(new.state, new.crosses)
    from agent_talk_links(new) l
         left join lateral agent_talk_seen(new.id, new.workspace_id, l.person_id, v_since) s on true
  on conflict do nothing;
  return null;
end $$;
-- place_agent_message makes a talk before its first message: the count of that one writes its rows.
select onebrain_deploy.trigger('agent_talks', 'agent_talks_jobs_new', $ddl$
create trigger agent_talks_jobs_new after insert on agent_talks
  for each row when (new.messages > 0) execute function agent_talks_jobs()
$ddl$);
select onebrain_deploy.trigger('agent_talks', 'agent_talks_jobs_more', $ddl$
create trigger agent_talks_jobs_more after update of messages, last_at, job_ids, person_ids, state, needs_person_id, audience_id, access_keys, access_checked_at on agent_talks
  for each row when (new.messages > 0 and (old.messages, old.last_at, old.job_ids, old.person_ids, old.state, old.needs_person_id, old.audience_id, old.access_keys, old.access_checked_at)
                     is distinct from (new.messages, new.last_at, new.job_ids, new.person_ids, new.state, new.needs_person_id, new.audience_id, new.access_keys, new.access_checked_at))
  execute function agent_talks_jobs()
$ddl$);

-- A rule is switched on: what somebody read because everybody may counts no more until it is judged by this
-- rule, so their place goes back to the newest message from or to them. Those were never hidden. It runs at
-- the commit, with the lock a send holds while it counts: no send waits for longer than this takes, and of
-- two at once the later one sees what the other wrote. That is 0.04 to 0.06 ms a row, nearly all of it to
-- write the row: 0.6 to 0.9 s for 15,000 talks with 100,000 messages, when all were read that way. Saves of
-- memories wait as long: whoever switches a rule on holds the lock of the rules (activate.ts).
--
-- A rule is removed: what it alone hid is there again, so their place comes forward to the newest message
-- they may read now. Only in a talk that not everybody may read, as whoever may is shown the talk's own time.
-- It settles each of them whole, as settle_agent_talk_jobs does it for one, and a change to that one changes
-- this one: agent-talks-tables.test.ts fails when the two leave a row differently. All of them in one
-- statement, with the keys of each person read once, and it writes the rows that change (DEV-36092). Called
-- for each talk, that function took 0.5 to 0.9 ms a talk, 7.7 s when all of those 15,000 hold a key (14.0 s on
-- a busy machine, where this takes 2.0 s): what is left is the rows themselves, 30,000 in eight indexes.
--
-- The talks first, in the order of their ids, and then their rows, as everybody who writes these has locked
-- the talk (agent_talks_jobs): a summary, a person's mark and the minute's job come without the log's lock.
-- A rule's row changes more than once before the commit (activated_at), and only what it says then counts.
create or replace function agent_talk_jobs_ruled() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_since timestamptz; v_ids uuid[]; v_nobody constant uuid := '00000000-0000-0000-0000-000000000000';
begin
  if not exists (select 1 from access_rules r
                  where r.id = new.id and r.state = new.state and r.activated_at is not distinct from new.activated_at) then
    return null;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('audit:' || new.workspace_id::text, 0));
  if new.state = 'active' then
    perform 1 from agent_talks t
      where t.workspace_id = new.workspace_id
        and exists (select 1 from agent_talk_jobs l where l.talk_id = t.id and not l.seen_own)
      order by t.id for no key update;
    update agent_talk_jobs l
       set (seen_at, seen_own, seen_keys) = (
             select s.at, coalesce(s.own, true), s.keys
               from (select 1) one left join lateral agent_talk_seen(l.talk_id, l.workspace_id, l.person_id, new.activated_at) s on true)
     where l.workspace_id = new.workspace_id and not l.seen_own;
    return null;
  end if;
  v_since := (select max(r.activated_at) from access_rules r where r.workspace_id = new.workspace_id and r.state = 'active');
  -- The talks in which somebody's place moves. A row without a person has keys as well: `v_nobody` stands for it.
  v_ids := array(
    with behind as materialized (
      select t.id, l.person_id, l.seen_at
        from agent_talks t join agent_talk_jobs l on l.talk_id = t.id
       where t.workspace_id = new.workspace_id
         and (agent_talk_shut(t) or not coalesce(t.access_checked_at >= v_since, v_since is null))
         and l.seen_at is distinct from l.last_at),
    people as materialized (
      select coalesce(p.id, v_nobody) as id, agent_person_keys(new.workspace_id, p.id) as keys
        from (select distinct b.person_id as id from behind b) p)
    select distinct b.id
      from behind b join people p on p.id = coalesce(b.person_id, v_nobody)
           cross join lateral agent_talk_seen_with(b.id, b.person_id, p.keys, v_since) s
     where s.at is distinct from b.seen_at);
  perform 1 from agent_talks t where t.id = any (v_ids) order by t.id for no key update;
  -- Each of their rows, as settle_agent_talk_jobs says it: `was` is what the row says now.
  with talks as materialized (
    select k.id, k.state, k.state_at, k.crosses, k.last_at, k.access_checked_at, k.access_keys,
           agent_talk_shelf(k.state, k.crosses) as shelf, agent_talk_shut(k) as shut,
           case when k.state = 'needs' then k.needs_person_id end as needs,
           k.audience_id = k.workspace_id and coalesce(k.access_checked_at >= v_since, v_since is null) as judged,
           (select max(m.created_at) from agent_messages m where m.talk_id = k.id and m.state in ('ready', 'delivered')) as last
      from agent_talks k where k.id = any (v_ids)),
  rows as materialized (
    select k.*, o.ctid as at, o.person_id, o.seen_state as was, o.seen_state_at as was_at,
           o.seen_state = 'needs' and o.needs_person_id = o.person_id as was_asked
      from talks k join agent_talk_jobs o on o.talk_id = k.id),
  people as materialized (
    select coalesce(p.id, v_nobody) as id, agent_person_keys(new.workspace_id, p.id) as keys
      from (select distinct r.person_id as id from rows r) p),
  said as (
    select r.at, r.shelf, r.needs, r.last_at, r.shut, r.access_checked_at, s.at as seen_at, coalesce(s.own, true) as seen_own,
           s.keys as seen_keys, n.state as seen_state, n.state_at as seen_state_at, agent_talk_shelf(n.state, r.crosses) as seen_shelf
      from rows r join people p on p.id = coalesce(r.person_id, v_nobody)
           left join lateral agent_talk_seen_with(r.id, r.person_id, p.keys, v_since) s on true
           cross join lateral (select r.last is null or coalesce(s.at >= r.last, false) as knows,
                                      r.judged and (r.access_keys is null or r.access_keys <@ p.keys) as whole) w
           cross join lateral (
             select r.state, case when w.whole or r.last is null then r.state_at
                                  when r.state = r.was then r.was_at
                                  else greatest(r.state_at, s.at) end as state_at
              where w.knows or r.needs = r.person_id
             union all
             select case when r.was_asked then 'open' else r.was end, r.was_at
              where (w.knows or r.needs = r.person_id) is not true) n)
  update agent_talk_jobs l
     set shelf = d.shelf, needs_person_id = d.needs, last_at = d.last_at, shut = d.shut, access_checked_at = d.access_checked_at,
         seen_at = d.seen_at, seen_own = d.seen_own, seen_keys = d.seen_keys, seen_state = d.seen_state,
         seen_state_at = d.seen_state_at, seen_shelf = d.seen_shelf
    from said d
   where l.ctid = d.at
     and (l.shelf, l.needs_person_id, l.last_at, l.shut, l.access_checked_at, l.seen_at, l.seen_own, l.seen_keys, l.seen_state,
          l.seen_state_at, l.seen_shelf)
         is distinct from (d.shelf, d.needs, d.last_at, d.shut, d.access_checked_at, d.seen_at, d.seen_own, d.seen_keys, d.seen_state,
                           d.seen_state_at, d.seen_shelf);
  return null;
end $$;
select onebrain_deploy.trigger('access_rules', 'agent_talk_jobs_ruled', $ddl$
create constraint trigger agent_talk_jobs_ruled after insert or update of state, activated_at on access_rules
  deferrable initially deferred for each row when (new.state = 'active') execute function agent_talk_jobs_ruled()
$ddl$);
select onebrain_deploy.trigger('access_rules', 'agent_talk_jobs_unruled', $ddl$
create constraint trigger agent_talk_jobs_unruled after update of state on access_rules
  deferrable initially deferred for each row when (old.state = 'active' and new.state = 'removed')
  execute function agent_talk_jobs_ruled()
$ddl$);

-- The talk a message goes into, before it is inserted: its question's, else the one these words went
-- out in to another job in the last 10 minutes, else the pair's live one, else a new one. The same words
-- join a talk of nothing but them, one message to each job but the sender's: everybody in a talk reads its
-- summary, so nobody new comes into one that was answered. A plain note inside a job starts none and names
-- its job. The lock is on the sender alone: an agent that writes to six jobs in six parallel calls makes
-- one talk, and two agents never wait for each other. So what is found here is what the talk was when
-- this send looked, and another sender's message can be on its way into it: count_agent_message looks
-- again with the talk locked, and has the last word.
create or replace function place_agent_message(p_from uuid, p_to uuid, p_kind text, p_question uuid, p_hash text)
  returns table (talk_id uuid, job_id uuid, audience_id uuid)
  language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id();
  f record; t record; v_crosses boolean; v_low uuid; v_high uuid; v_me uuid := message_person();
begin
  select s.person_id, coalesce(s.job_id, s.root_id) as job, s.private or s.limited as hidden into f
    from agent_sessions s where s.id = p_from and s.workspace_id = v_ws;
  select s.person_id, coalesce(s.job_id, s.root_id) as job, s.private or s.limited as hidden into t
    from agent_sessions s where s.id = p_to and s.workspace_id = v_ws;
  if f is null or t is null or (v_me is not null and v_me not in (f.person_id, t.person_id)) then
    raise exception 'only somebody whose agent is in it places a message' using errcode = 'OB403';
  end if;
  audience_id := case when f.hidden then f.person_id when t.hidden then t.person_id else v_ws end;
  v_crosses := f.job <> t.job;
  if p_question is not null then
    select k.id into talk_id from agent_messages q join agent_talks k on k.id = q.talk_id
     where q.id = p_question and q.workspace_id = v_ws and k.audience_id = place_agent_message.audience_id;
    if found then return next; return; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('agent_talks:' || p_from, 0));
  v_low := least(case when v_crosses then f.job else p_from end, case when v_crosses then t.job else p_to end);
  v_high := greatest(case when v_crosses then f.job else p_from end, case when v_crosses then t.job else p_to end);
  select k.id into talk_id from (
      (select k.id, 1 as rank, k.last_at from agent_talks k
        where k.from_id = p_from and k.text_hash = p_hash and k.first_at > now() - interval '10 minutes'
          and k.audience_id = place_agent_message.audience_id
          and k.messages = cardinality(k.job_ids) - 1
          -- Once it is to several jobs it takes one for each: a second one would be moved out again.
          and (k.pair_low is not null or t.job <> all (k.job_ids))
        order by k.first_at desc limit 1)
      union all
      (select k.id, 2, k.last_at from agent_talks k
        where k.pair_low = v_low and k.pair_high = v_high and k.last_at > now() - interval '30 minutes'
          and k.audience_id = place_agent_message.audience_id
        order by k.last_at desc limit 1)) k
   order by k.rank limit 1;
  if talk_id is null then
    if p_kind = 'note' and not v_crosses then
      job_id := f.job;
    else
      insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, pair_low, pair_high, from_id, text_hash)
      values (v_ws, audience_id, v_crosses, array[f.job] || case when v_crosses then array[t.job] else '{}'::uuid[] end,
              array[f.person_id] || case when t.person_id <> f.person_id then array[t.person_id] else '{}'::uuid[] end,
              v_low, v_high, p_from, p_hash)
      returning id into talk_id;
    end if;
  end if;
  return next;
end $$;

-- The words a message is found by, once. Nothing waits for this row, so a send writes it before its audit
-- event: making the stems and their index entries is the slow part, and holds no lock there. It notes the
-- message for the count below, in a setting that ends with the transaction.
create or replace function write_agent_message_words(p_id uuid, p_text text, p_parts text[]) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id(); m agent_messages; v_me uuid := message_person();
begin
  select * into m from agent_messages where id = p_id and workspace_id = v_ws and state in ('ready', 'delivered');
  if m.id is null or m.audience_id is null or (v_me is not null and v_me not in (m.from_person_id, m.to_person_id)) then
    raise exception 'a message gets its words once it is ready, by one of its two people' using errcode = 'OB403';
  end if;
  insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, access_keys, access_checked_at, stems)
  values (m.id, v_ws, case when m.talk_id is null then 'note' else 'talk' end, coalesce(m.talk_id, m.id), m.created_at, m.audience_id,
          array[m.from_person_id, m.to_person_id], m.access_keys, m.access_checked_at,
          agent_message_stems(p_text, p_parts))
  on conflict (id) do nothing;
  if found then
    perform set_config('onebrain.uncounted', concat(current_setting('onebrain.uncounted', true), m.id, ','), true);
  end if;
end $$;

-- The send's last statement: the talk, then the rows of the jobs in the order of their ids, so two sends
-- never wait for each other in a ring. It counts a message whose words this transaction wrote, once. With
-- a text it writes the words first, for a caller that did not.
-- open_* is what every member may read. It may be lower than what one of them may read, never higher.
--
-- Everybody in a talk reads its row, so a talk is one of two things and never both: the talk of a pair,
-- with every message between its two jobs (or its two sessions), or the same words from one session to
-- several jobs and nothing else. A talk with one note is both, and place_agent_message, which locks the
-- sender alone, can put a copy for a third job and a message of the pair into it at the same moment. So
-- this function decides, with the talk locked: the counts of a talk come one after the other, and each
-- sees what the ones before it left. A message stays in its talk when
-- - it is the first one counted there, or the answer to a question in it, or a person's own word, which
--   nothing placed: the person chose the talk on the board, or
-- - it brings no new job, and the talk is still the talk of a pair (pair_low), or
-- - it brings a new job, as a note of the session that started the talk, and the talk holds a hash and
--   one message for each job but the first. Such a note is a copy: by its pair a talk is only found for
--   its own two jobs. And such a talk holds copies alone: a message of the pair brings no job, and an
--   answer that brings one comes after its question, which brought none.
-- Else it gets a talk of its own, as place_agent_message would have made it, and the old one stays as it
-- was: only a question that leaves takes along what an earlier count of its transaction gave the talk for
-- it. Of two that may not share a talk the first one counted stays, whatever the order of their other
-- statements. This holds for callers that keep the README's rule: each message that is placed is inserted
-- with that talk and counted in the same transaction, of several all are placed before the first count,
-- and an answer is counted after its question: counted before it, it would stay where the question leaves.
-- A person's own word is written into the talk the person chose and never placed: placed with the words
-- of a note that went to another job, it would join the copies of that note, and stay.
create or replace function count_agent_message(p_id uuid, p_text text default null, p_parts text[] default null) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  m agent_messages; v_me uuid := message_person(); v_since timestamptz;
  v_jobs uuid[]; v_job uuid; v_open boolean; v_k record; v_asked_in uuid; v_asked timestamptz; v_decided timestamptz; v_state text; v_uncounted text;
  v_more boolean; v_copy boolean; f record; t record; v_from uuid; v_crosses boolean; v_own record; v_hidden boolean;
begin
  select * into m from agent_messages where id = p_id and workspace_id = v_ws and state in ('ready', 'delivered');
  if m.id is null or m.audience_id is null or (v_me is not null and v_me not in (m.from_person_id, m.to_person_id)) then
    raise exception 'a message is counted once it is ready, by one of its two people' using errcode = 'OB403';
  end if;
  if p_text is not null then perform write_agent_message_words(p_id, p_text, coalesce(p_parts, '{}')); end if;
  v_uncounted := coalesce(current_setting('onebrain.uncounted', true), '');
  if strpos(v_uncounted, m.id::text) = 0 then
    if exists (select 1 from agent_message_words w where w.id = m.id) then return; end if;
    raise exception 'the words of a message are written before it is counted';
  end if;
  perform set_config('onebrain.uncounted', replace(v_uncounted, m.id || ',', ''), true);
  -- The lock of the audit event (audit_events_chain), which a send holds by now. Whoever counts before its
  -- event takes it here: with a talk or a job locked first, that one and a send would wait for each other.
  perform pg_advisory_xact_lock(hashtextextended('audit:' || v_ws::text, 0));
  v_since := agent_rules_since();

  -- Each once and in order: `distinct` sorts them.
  select array_agg(distinct coalesce(s.job_id, s.root_id)), coalesce(bool_or(s.private or s.limited), false)
    into v_jobs, v_hidden
    from agent_sessions s where s.id in (m.from_id, m.to_id, m.about_id);
  -- A session of it turned private, or got a key for one folder, after this message was placed for
  -- everybody: agent_session_hidden (428-agent-summaries.sql) had that lock before this did, and so never
  -- read this message. Refused as a transaction that Postgres rolled back: sent again, it is placed for
  -- the people of that session alone, or is told that the agent cannot be reached. Not a person's own
  -- words: those are for the people of their talk, whichever session stands for an agent that ended
  -- (readersOf, person.ts), and the check of the talk below holds for them too.
  if v_hidden and m.audience_id = v_ws and not m.by_person then
    raise exception 'a session of this message turned private while it was sent' using errcode = '40001';
  end if;
  if m.reply_to is not null then
    select q.talk_id into v_asked_in from agent_messages q where q.id = m.reply_to;
  end if;
  -- The message's talk, and its question's where that is another one: a session that turned private
  -- after it was asked answers in a talk of its own. Locked by a statement of its own: an update that
  -- read the questions itself would write what it saw before it waited for the lock.
  for v_k in select k.id, k.state, k.needs_why, k.decided_at, greatest(k.state_at, k.summarized_at) as written_at,
                    k.messages, k.job_ids, k.pair_low, k.from_id, k.text_hash, k.audience_id
               from agent_talks k where k.id in (m.talk_id, v_asked_in) order by k.id for no key update loop
    -- A message is for the same people as its talk. This talk went with a session that turned private
    -- after the message was placed in it (agent_session_hidden): refused as above, and sent again it
    -- starts a talk that everybody may read.
    if v_k.id = m.talk_id and v_k.audience_id is distinct from m.audience_id then
      raise exception 'the talk of this message was closed while it was sent' using errcode = '40001';
    end if;
    if v_k.id = m.talk_id and v_k.messages > 0 and v_k.id is distinct from v_asked_in and not m.by_person then
      v_more := not coalesce(v_jobs, '{}') <@ v_k.job_ids;
      -- Never null: a notice has no from_id, and is no copy.
      v_copy := v_more and m.kind = 'note' and coalesce(m.from_id = v_k.from_id, false) and v_k.text_hash is not null;
      if (v_more and not (v_copy and v_k.messages = cardinality(v_k.job_ids) - 1))
         or (not v_more and v_k.pair_low is null) then
        -- A talk of its own. A copy keeps its hash, so the next copies find it. A notice is from the
        -- session it is about. One that names none is a talk in the receiver's job, with no pair.
        select s.id, s.person_id, coalesce(s.job_id, s.root_id) as job into f
          from agent_sessions s where s.id = coalesce(m.from_id, m.about_id);
        select s.id, s.person_id, coalesce(s.job_id, s.root_id) as job into t
          from agent_sessions s where s.id = m.to_id;
        v_from := coalesce(f.job, t.job);
        v_crosses := v_from <> t.job;
        insert into agent_talks as k (workspace_id, audience_id, crosses, job_ids, person_ids, pair_low, pair_high, from_id, text_hash)
        values (v_ws, m.audience_id, v_crosses, array[v_from] || case when v_crosses then array[t.job] else '{}'::uuid[] end,
                array[coalesce(f.person_id, m.from_person_id)]
                  || case when t.person_id <> coalesce(f.person_id, m.from_person_id) then array[t.person_id] else '{}'::uuid[] end,
                case when v_crosses then least(v_from, t.job) when f.id is not null then least(f.id, t.id) end,
                case when v_crosses then greatest(v_from, t.job) when f.id is not null then greatest(f.id, t.id) end,
                f.id, case when v_copy then v_k.text_hash end)
        returning k.id, k.state, k.needs_why, k.decided_at, greatest(k.state_at, k.summarized_at) as written_at,
                  k.messages, k.job_ids, k.pair_low, k.from_id, k.text_hash, k.audience_id into v_own;
        m.talk_id := v_own.id;
        update agent_messages set talk_id = m.talk_id where id = m.id;
        update agent_message_words set found_id = m.talk_id where id = m.id;
        if m.kind = 'question' then
          -- A count of this transaction before this one saw the question in the old talk, and wrote the talk
          -- as asked, and as still waiting where it waited for an answer. Its own questions count as below:
          -- not one whose words are gone, nor one from before a person decided the talk.
          select min(q.created_at) into v_asked from agent_messages q
           where q.talk_id = v_k.id and q.kind = 'question' and q.answered_at is null and q.state in ('ready', 'delivered')
             and q.text_enc is not null and q.created_at > coalesce(v_k.decided_at, '-infinity');
          v_state := case when v_k.state = 'needs' and v_k.needs_why = 'unanswered' and v_asked is null then 'open' else v_k.state end;
          update agent_talks set asked_at = v_asked, state = v_state, state_at = case when state = v_state then state_at else now() end
           where id = v_k.id and asked_at is distinct from v_asked;
        end if;
        -- From here on the talk is the new one, with all that is read of it: nobody decided that one.
        v_k := v_own;
      end if;
    end if;
    -- With an answer to the board's own words a person decided the talk as these had it. A question from
    -- before stays open between the agents, and the board does not ask the person again for it.
    v_decided := case when v_k.id = m.talk_id and m.by_person and m.answers = '{}' and v_k.state = 'needs'
                      then v_k.written_at else v_k.decided_at end;
    -- One whose words are gone (427-agent-message-expire.sql) waits for nobody.
    select min(q.created_at) into v_asked from agent_messages q
     where q.talk_id = v_k.id and q.kind = 'question' and q.answered_at is null and q.state in ('ready', 'delivered')
       and q.text_enc is not null and q.created_at > coalesce(v_decided, '-infinity');
    -- With an answer nobody was told of what is still open: the minute's job looks whose question that is.
    v_state := case when v_k.id = m.talk_id and m.by_person then 'open'
                    when v_k.state = 'needs' and (v_k.needs_why <> 'unanswered' or (v_asked is not null and m.kind <> 'answer')) then 'needs'
                    when v_k.state = 'needs' or v_k.id = m.talk_id then 'open'
                    else v_k.state end;
    if v_k.id <> m.talk_id then
      -- Its sentence says the question is open, and no message comes in here to have it written anew. Its
      -- state keeps its time: who reads this talk may not read the answer, nor learn when it was given.
      update agent_talks set asked_at = v_asked, state = v_state, unsummarized = unsummarized + 1
       where id = v_k.id;
      continue;
    end if;
    update agent_talks k set
      messages = k.messages + 1, unsummarized = k.unsummarized + 1,
      -- Its first one gives it its times: one that was checked first is older than the talk.
      first_at = case when k.messages = 0 then m.created_at else least(k.first_at, m.created_at) end,
      last_at = case when k.messages = 0 then m.created_at else greatest(k.last_at, m.created_at) end,
      job_ids = k.job_ids || array(select unnest(v_jobs) except select unnest(k.job_ids)),
      person_ids = k.person_ids || array(select unnest(array[m.from_person_id, m.to_person_id]) except select unnest(k.person_ids)),
      pair_low = case when v_jobs <@ k.job_ids then k.pair_low end,
      pair_high = case when v_jobs <@ k.job_ids then k.pair_high end,
      access_keys = case when k.access_keys is null then m.access_keys when m.access_keys is null then k.access_keys
                         else array(select unnest(k.access_keys) union select unnest(m.access_keys)) end,
      access_checked_at = case when k.messages = 0 then m.access_checked_at
                               when k.access_checked_at is null or m.access_checked_at is null then null
                               else least(k.access_checked_at, m.access_checked_at) end,
      asked_at = v_asked, decided_at = v_decided, state = v_state,
      -- A talk that a person's own word starts is no talk of copies: the same words never find it.
      text_hash = case when m.by_person and k.messages = 0 then null else k.text_hash end,
      -- Since when: it moves only when the state does.
      state_at = case when k.state = v_state then k.state_at else now() end
     where k.id = m.talk_id;
  end loop;
  -- Never null: a message that was not checked, with a rule in force, is not open.
  v_open := m.audience_id = v_ws and m.access_keys is null and coalesce(m.access_checked_at >= v_since, v_since is null);
  -- A job's first message makes its row, and is counted on the second round. An upsert would do both, but the
  -- table has two unique indexes: beside another writer of a busy job's row, one in about 1,000 then ended
  -- the send with 40P01 or 23505. A new row is checked since now only when this send knows of a rule: one
  -- that is being switched on meanwhile holds from before now, so the row would pass as checked against it.
  -- With no rule on it is checked since the last one was removed (DEV-34665): all it has is counted with no
  -- rule, so nothing is to count again for that removal, and the minute's look at the jobs finds none of them
  -- (message_checks_older, 433-agent-older-messages.sql). A rule this send does not know of yet is switched
  -- on after every removal it knows, so to that rule the row is from before it, as one with no time is.
  foreach v_job in array coalesce(v_jobs, '{}') loop
    for i in 1..2 loop
      update agent_jobs j set
        messages = j.messages + 1, notes = j.notes + (m.talk_id is null)::int, unsummarized = j.unsummarized + 1,
        last_at = greatest(j.last_at, m.created_at),
        last_note_at = greatest(j.last_note_at, case when m.talk_id is null then m.created_at end),
        open_messages = j.open_messages + v_open::int, open_notes = j.open_notes + (v_open and m.talk_id is null)::int,
        open_last_at = greatest(j.open_last_at, case when v_open then m.created_at end),
        open_last_note_at = greatest(j.open_last_note_at, case when v_open and m.talk_id is null then m.created_at end)
       where j.id = v_job;
      exit when found;
      insert into agent_jobs (id, workspace_id, person_id, last_at, access_checked_at)
      select s.id, v_ws, s.person_id, m.created_at,
             case when v_since is not null then now()
                  else (select max(r.removed_at) from access_rules r
                         where r.workspace_id = v_ws and r.state = 'removed' and r.activated_at is not null) end
        from agent_sessions s where s.id = v_job
      on conflict do nothing;
    end loop;
  end loop;
end $$;

-- The words go with the text, whoever deletes it.
create or replace function agent_message_words_gone() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from agent_message_words where id = old.id;
  return null;
end $$;
select onebrain_deploy.trigger('agent_messages', 'agent_messages_words_gone', $ddl$
create trigger agent_messages_words_gone after update of text_enc on agent_messages
  for each row when (old.text_enc is not null and new.text_enc is null) execute function agent_message_words_gone()
$ddl$);
select onebrain_deploy.trigger('agent_messages', 'agent_messages_words_deleted', $ddl$
create trigger agent_messages_words_deleted after delete on agent_messages
  for each row execute function agent_message_words_gone()
$ddl$);

select onebrain_deploy.row_security('agent_talks');
select onebrain_deploy.row_security('agent_talk_jobs');
select onebrain_deploy.row_security('agent_jobs');
select onebrain_deploy.row_security('agent_message_words');
select onebrain_deploy.row_security('agent_talk_marks');
select onebrain_deploy.row_security('agent_board_visits');
revoke all on agent_talks, agent_talk_jobs, agent_jobs, agent_message_words, agent_talk_marks, agent_board_visits
  from onebrain_app, onebrain_worker, onebrain_loop;

-- Whether a message in this talk is not for the caller, a team agent whose person is in it: one that its own
-- key did not send, and that is neither its person's nor judged for everybody since the newest rule, or has a
-- key it does not hold. It counts as its person and reads with its own keys, so
-- what agent_talk_jobs says its person knows is not what the agent may know: it reads all of the talk or
-- nothing of it, as whoever is not in it. Its person keeps the talk, and reads of it what a message they
-- may read tells (agent_talk_jobs, agent_talk_tells). A definer, as behind the policy of agent_messages
-- the caller sees no such message. Asked only where not everybody who holds the talk's keys may read it.
--
-- One of its person's from before the newest rule has no key to fail on: nobody asked that rule about it.
-- So for the agent such a message counts only once it is judged since, as for whoever is not in the talk,
-- unless it went to a session of the agent's own key: what it was handed itself stays its own, as what
-- it sent (agent_messages_app says the same). That one stands in a condition of its own, behind the first:
-- a message that passes there asks for no session, as before.
--
-- What its person keeps to their own agents (a private folder, a key for one folder) is not for it
-- either, whatever the rules: agent_team_reads (420-agent-messages.sql) says both, so such a talk is
-- the agent's only when a session of its own key sent or was handed every message in it.
--
-- The same words to several agents are a talk of copies and nothing else (count_agent_message): whoever
-- may read one of them has read them all, also while nobody judged the copy to another agent yet. Only while
-- it holds one message for each job but the first: a person's own word stays in the talk they chose, and can
-- bring a job, which leaves a talk of a pair without its pair. Its other notes are no copies of each other.
-- Not of what its person keeps to their own agents: there a copy to somebody else is none of its own.
--
-- Asked first, from the talk's own row: one that its person keeps to their own agents, with no session
-- of the agent's key in any of its jobs, has no message that key sent or was handed, as a talk has the
-- job of every session that wrote or got a message in it (count_agent_message). So it is closed, and none
-- of its messages is read: a job page of that person's private work asks this for every talk of it.
create or replace function agent_talk_closed(p_talk uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from agent_talks k
                  where k.id = p_talk and k.workspace_id = app_workspace_id()
                    and not o.own and not agent_team_reads(k.audience_id, null, o.me, null)
                    and not exists (select 1 from agent_sessions s
                                     where s.principal_id = app_principal_id()
                                       and (s.job_id = any (k.job_ids) or s.job_id is null and s.root_id = any (k.job_ids))))
      or exists (select 1 from agent_messages m join agent_talks k on k.id = m.talk_id
                        cross join (select readable_access_keys() as keys, agent_rules_since() as since offset 0) r
                  where m.workspace_id = app_workspace_id() and m.talk_id = p_talk
                    and m.state in ('ready', 'delivered')
                    and not ((((o.me in (m.from_person_id, m.to_person_id)
                                or (m.kind = 'notice' and coalesce(m.audience_id = o.me, false)))
                               and (o.own or agent_team_reads(m.audience_id, m.access_checked_at, o.me, r.since)))
                              or (coalesce(m.audience_id = m.workspace_id, false) and coalesce(m.access_checked_at >= r.since, r.since is null)))
                             and (m.access_keys is null or m.access_keys <@ r.keys))
                    and not (m.from_person_id = o.me
                             and (o.own
                                  or exists (select 1 from agent_sessions s
                                              where s.id = m.from_id and s.principal_id = app_principal_id())))
                    and not (m.to_person_id = o.me and (m.access_keys is null or m.access_keys <@ r.keys)
                             and not agent_team_reads(m.audience_id, m.access_checked_at, o.me, r.since)
                             and exists (select 1 from agent_sessions s
                                          where s.id = m.to_id and s.principal_id = app_principal_id()))
                    and not (k.text_hash is not null and k.pair_low is null and k.messages = cardinality(k.job_ids) - 1
                             and m.kind = 'note' and not m.by_person
                             and agent_team_reads(m.audience_id, null, o.me, null)
                             and exists (select 1 from agent_messages c
                                          where c.workspace_id = m.workspace_id and c.talk_id = m.talk_id
                                            and c.from_id = m.from_id and c.kind = 'note'
                                            and c.state in ('ready', 'delivered')
                                            and ((o.me in (c.from_person_id, c.to_person_id)
                                                  and (o.own or agent_team_reads(c.audience_id, c.access_checked_at, o.me, r.since)
                                                       or exists (select 1 from agent_sessions s
                                                                   where s.id = c.to_id and s.principal_id = app_principal_id())))
                                                 or (coalesce(c.audience_id = c.workspace_id, false) and coalesce(c.access_checked_at >= r.since, r.since is null)))
                                            and (c.access_keys is null or c.access_keys <@ r.keys))))
    -- Who asks, read once for both questions.
    from (select x.me, agent_own(x.me, app_acts_as()) as own from (select message_person() as me offset 0) x offset 0) o
$$;
revoke execute on function agent_talk_closed(uuid) from public;
grant execute on function agent_talk_closed(uuid) to onebrain_app;

-- Every member reads every talk. These two are the only ones of
-- their names: both files run on every deploy, and two texts for one name would replace each other.
-- `case ... <> 1` keeps the planner's guess of the rows a policy lets through right.
--
-- DEV-33773: a message is handed out, on the line and in every list, by this policy. Its sender's
-- person reads it in any state. Its receiver's person reads it while they hold every key it has: a
-- rule can stop admitting somebody after a message was let through, and from the next statement on
-- it is theirs no more. A team agent reads with its own keys, not its person's (agent_session_reader,
-- 425-agent-message-access.sql): of what that person's agents sent, only what its own key sent goes
-- without them. A notice is its audience's as it is its receiver's (agent_may_read).
--
-- A message from before the newest rule has no key: nobody asked that rule about it. Its two people keep
-- it. A team agent is neither of them: it gets one of its person's only once it is judged since that
-- rule, as everybody outside of the talk, or when the message went to a session of its own key. With
-- no rule on, and after the last one went, it reads what it read before: then both sides of that
-- comparison are -infinity, which reads the rules once and not twice. And never one that its person
-- keeps to their own agents (the audience is that person), but what its own key sent or was handed:
-- agent_team_reads (420-agent-messages.sql) says both.
select onebrain_deploy.policy('agent_messages', 'agent_messages_app', $ddl$
create policy agent_messages_app on agent_messages for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and case when from_person_id = (select message_person())
                       and ((select message_own())
                            or exists (select 1 from agent_sessions s
                                        where s.id = agent_messages.from_id
                                          and s.principal_id = (select app_principal_id()))) then 0
                  when state not in ('ready', 'delivered') then 1
                  when ((select message_person()) in (from_person_id, to_person_id)
                        or (kind = 'notice' and audience_id = (select message_person())))
                       and (access_keys is null or access_keys <@ (select readable_access_keys()))
                       and ((select message_own())
                            or agent_team_reads(audience_id, access_checked_at, (select message_person()),
                                                (select agent_rules_since()))
                            or exists (select 1 from agent_sessions s
                                        where s.id = agent_messages.to_id
                                          and s.principal_id = (select app_principal_id()))) then 0
                  when audience_id = workspace_id
                       and (access_keys is null or access_keys <@ (select readable_access_keys()))
                       and ((select agent_rules_since()) is null
                            or access_checked_at >= (select agent_rules_since())) then 0
                  else 1 end <> 1)
$ddl$);
-- by_person is a person's own word: an agent's key never writes one.
select onebrain_deploy.policy('agent_messages', 'agent_messages_app_insert', $ddl$
create policy agent_messages_app_insert on agent_messages for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and from_person_id = (select message_person())
              and state in ('checking', 'ready')
              -- One reads as from One Brain: write_agent_notice (426-agent-overlaps.sql) decides.
              and kind <> 'notice'
              and (not by_person or from_person_id = (select app_principal_id()))
              -- Nobody writes into a session they may not see: a private one of another person.
              and exists (select 1 from agent_sessions s where s.id = agent_messages.to_id))
$ddl$);
-- DEV-34665: the jobs that hold a session of the caller's own key, read once for a statement by the policy of
-- agent_talks below. A definer in plpgsql, as message_person(): it keeps its plan, and asks no policy of
-- sessions for each row.
create or replace function agent_key_jobs() returns uuid[]
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return array(select distinct coalesce(s.job_id, s.root_id) from agent_sessions s
                where s.workspace_id = app_workspace_id() and s.principal_id = app_principal_id());
end $$;
revoke execute on function agent_key_jobs() from public;
grant execute on function agent_key_jobs() to onebrain_app;

-- A team agent whose person is in a talk reads all of it or nothing (agent_talk_closed). Right after a new
-- rule no talk of that person is judged since, and asking that function for each of them took the first
-- screen seconds at 150,000 messages (DEV-34665). So the talk's own row is asked first, and the
-- function only where that row cannot say that the talk is closed. It can, and says the same as the
-- function, for a talk that is not judged since the newest rule, has no job with a session of the agent's
-- key, and is no talk of copies:
-- - its time is the oldest check of its messages, and null while one has none (count_agent_message,
--   agent_messages_judged), so one of its messages is not judged since the rule. A message keeps its row
--   for good, so a talk has one;
-- - such a message is the agent's only as what a session of its own key sent or was handed, and a talk
--   has the job of every session that wrote or got a message in it, which a session never changes;
-- - or as one of the same words to several agents, which is a talk with text_hash and no pair.
-- With no rule on, and with every talk judged since the newest one, the row says nothing and the function
-- is asked as before: agent_key_jobs() is not read then. A row that is wrong can only close more: a time
-- that is too old, or a job that is missing. packages/domain/test/messages/board-hidden.test.ts holds this
-- against the policy without the first question, for every kind of reader.
select onebrain_deploy.policy('agent_talks', 'agent_talks_app', $ddl$
create policy agent_talks_app on agent_talks for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and case when audience_id = workspace_id
                       and (access_keys is null or access_keys <@ (select readable_access_keys()))
                       and ((select agent_rules_since()) is null
                            or access_checked_at >= (select agent_rules_since())) then 0
                  when (select message_person()) = any (person_ids)
                       and ((select message_own())
                            or ((coalesce(access_checked_at >= (select agent_rules_since()), (select agent_rules_since()) is null)
                                 or job_ids && (select agent_key_jobs())
                                 or (text_hash is not null and pair_low is null))
                                and not agent_talk_closed(id))) then 0
                  else 1 end <> 1)
$ddl$);
-- Ids and times of the whole workspace, so a row alone says nothing about what its caller may read.
-- Whoever reads these rows for a caller does one of three things before anything is counted or told:
-- - join agent_talks, whose policy says which talks they may open;
-- - ask for rows of their own person_id, by the columns that start with seen_;
-- - ask for a talk that everybody may read: not shut, and access_checked_at since the newest rule.
-- In a talk that they read only in part a row of somebody else can come from a message they may not read:
-- agent_talk_known_jobs (423-agent-board.sql) says which jobs they may know there.
-- With the talks' own rule in this policy the board took as long as before without an access rule. Right
-- after a new rule somebody's board, narrowed to the agents of who owns a quarter of 20,000 jobs, went
-- from 88 to 665 ms, as every row then asks for its talk (DEV-33778).
select onebrain_deploy.policy('agent_talk_jobs', 'agent_talk_jobs_app', $ddl$
create policy agent_talk_jobs_app on agent_talk_jobs for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
-- A summary that is not open is for its job's own person alone. A team agent counts as that person and
-- reads with its own keys, so it gets such a row only of a job it started itself. And of a job from before
-- the newest rule only that one: its numbers and its open summary rest on messages that nobody asked that
-- rule about, so the agent gets the row again once the job is judged since, as everybody else does.
-- A job whose top session its person keeps to their own agents is not its person's job to it at all: it
-- gets that row as anybody else does, by the last condition. Whether it is such a one the policy of
-- agent_sessions says (agent_own, 420-agent-messages.sql): a job has its top session, and that one
-- does not show to the agent then.
-- And a row is there as soon as anything was written in its job, also by a session of another key of that
-- person that works in a private folder, or what a rule keeps from the agent. So the agent gets a row of
-- its person's only once something in the job is for everybody, or its own key sent or was handed a
-- message there (agent_job_keyed): else a page that appears would tell it of the rest. Asked last, of the
-- rows the rest lets through, and only where nothing is for everybody: it reads the job's sessions.
-- A definer in plpgsql: asked inside a policy, it keeps its plan and asks no policy of sessions and messages
-- again. So it counts itself what the agent reads of its own key by agent_messages_app: all that key
-- sent, and what it was handed with keys the agent holds.
create or replace function agent_job_keyed(p_job uuid) returns boolean
  language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return exists (select 1 from agent_sessions s
                  where s.workspace_id = app_workspace_id() and s.principal_id = app_principal_id()
                    and (s.job_id = p_job or s.job_id is null and s.root_id = p_job)
                    and (exists (select 1 from agent_messages m where m.from_id = s.id and m.state in ('ready', 'delivered'))
                         or exists (select 1 from agent_messages m where m.to_id = s.id and m.state in ('ready', 'delivered')
                                       and (m.access_keys is null or m.access_keys <@ readable_access_keys()))));
end $$;
revoke execute on function agent_job_keyed(uuid) from public;
grant execute on function agent_job_keyed(uuid) to onebrain_app;
select onebrain_deploy.policy('agent_jobs', 'agent_jobs_app', $ddl$
create policy agent_jobs_app on agent_jobs for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and case when person_id = (select message_person())
                       and ((select message_own())
                            or exists (select 1 from agent_sessions s where s.id = agent_jobs.id))
                  then case when (select message_own())
                                 or ((((summary_open or num_nonnulls(label_enc, title_enc, now_enc, summary_enc) = 0)
                                       and coalesce(access_checked_at, '-infinity') >= (select coalesce(agent_rules_since(), '-infinity')))
                                      or exists (select 1 from agent_sessions s
                                                  where s.id = agent_jobs.id
                                                    and s.principal_id = (select app_principal_id())))
                                     and (open_messages > 0 or agent_job_keyed(id))) then 0 else 1 end
                  when open_messages > 0
                       and ((select agent_rules_since()) is null
                            or access_checked_at >= (select agent_rules_since())) then 0
                  else 1 end <> 1)
$ddl$);
select onebrain_deploy.policy('agent_talk_marks', 'agent_talk_marks_app', $ddl$
create policy agent_talk_marks_app on agent_talk_marks for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and person_id = (select message_person()))
  with check (workspace_id = (select app_workspace_id()) and person_id = (select message_person()))
$ddl$);
select onebrain_deploy.policy('agent_board_visits', 'agent_board_visits_app', $ddl$
create policy agent_board_visits_app on agent_board_visits for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and person_id = (select message_person()))
  with check (workspace_id = (select app_workspace_id()) and person_id = (select message_person()))
$ddl$);
-- Nobody reads the words through the API but by a definer, which answers ids alone.
select onebrain_deploy.policy('agent_message_words', 'agent_message_words_app', $ddl$
create policy agent_message_words_app on agent_message_words for select to onebrain_app using (false)
$ddl$);
do $$ declare t text; begin
  foreach t in array array['agent_talks', 'agent_talk_jobs', 'agent_jobs', 'agent_message_words', 'agent_talk_marks', 'agent_board_visits'] loop
    perform onebrain_deploy.policy(t, t || '_worker', format($ddl$
create policy %I on %I for all to onebrain_worker
  using (workspace_id = (select app_workspace_id())) with check (workspace_id = (select app_workspace_id()))
$ddl$, t || '_worker', t));
  end loop;
end $$;
grant select on agent_talks, agent_talk_jobs, agent_jobs to onebrain_app;
grant select, insert, update, delete on agent_talk_marks, agent_board_visits to onebrain_app;
grant select, insert, update, delete on agent_talks, agent_talk_jobs, agent_jobs, agent_message_words, agent_talk_marks, agent_board_visits
  to onebrain_worker;
grant update (talk_id, job_id, audience_id, access_keys, access_checked_at) on agent_messages to onebrain_worker;

revoke execute on function agent_rules_since(), agent_message_stems(text, text[]), agent_person_keys(uuid, uuid),
  agent_may_read(agent_messages, uuid, uuid[], timestamptz), agent_talk_seen(uuid, uuid, uuid, timestamptz),
  agent_talk_seen_with(uuid, uuid, uuid[], timestamptz), settle_agent_talk_jobs(agent_talks), agent_talks_jobs(), agent_talk_jobs_ruled(), agent_talk_links(agent_talks),
  agent_talk_shelf(text, boolean), agent_talk_shut(agent_talks), place_agent_message(uuid, uuid, text, uuid, text),
  write_agent_message_words(uuid, text, text[]), count_agent_message(uuid, text, text[]), agent_message_words_gone(),
  agent_message_readers(uuid, uuid, uuid[], uuid[], timestamptz), agent_message_words_readers(), agent_message_reader_query(uuid, uuid[]) from public;
grant execute on function agent_rules_since(), place_agent_message(uuid, uuid, text, uuid, text),
  write_agent_message_words(uuid, text, text[]), count_agent_message(uuid, text, text[]) to onebrain_app, onebrain_worker;
-- The worker writes rows of agent_message_words itself, and the trigger runs as it.
grant execute on function agent_message_readers(uuid, uuid, uuid[], uuid[], timestamptz),
  agent_message_stems(text, text[]) to onebrain_worker;
grant execute on function agent_message_reader_query(uuid, uuid[]) to onebrain_app;
-- What the worker writes for one person rests on what that person may read.
grant execute on function agent_person_keys(uuid, uuid), agent_may_read(agent_messages, uuid, uuid[], timestamptz) to onebrain_worker;
-- INDEX DESIGN
-- One for each group a search looks in (422-agent-message-search.sql). With one for all of them it walked the
-- entries of all three for each: four times slower on 3 million messages (DEV-33784). A row is in one of them.
select onebrain_deploy.index($ddl$
create index if not exists agent_message_words_talk_stems_idx on agent_message_words using gin (stems) with (fastupdate = off)
  where finds = 'talk'
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists agent_message_words_job_stems_idx on agent_message_words using gin (stems) with (fastupdate = off)
  where finds = 'job'
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists agent_message_words_note_stems_idx on agent_message_words using gin (stems) with (fastupdate = off)
  where finds = 'note'
$ddl$);
-- INDEX DESIGN END
