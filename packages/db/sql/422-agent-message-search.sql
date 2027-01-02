-- DEV-33784: search over past messages (packages/domain/src/messages/search.ts). Safe to run again.
--
-- The words are in agent_message_words, which no caller reads (421-agent-talks.sql): the definer below is
-- the one door, and it answers ids alone. It applies the reader's rights before it cuts, so what they may
-- not read neither takes a place nor shows in a count. The names behind the ids are then read as the caller.
--
-- A row of words holds a copy of who may read it, and the index is asked with that. The copy only narrows
-- what is looked at: each row that passes it is then asked for again where the rights are kept, before it
-- counts or takes a place in a page (agent_word_open). A copy does not follow a job that nothing open is
-- left of, or a talk that got a message somebody outside of it may not open.

-- One word as somebody typed it, whatever is in it, as a query for the index. With p_prefix its start.
create or replace function agent_lexeme(p_word text, p_prefix boolean) returns tsquery
  language sql immutable set search_path = public, pg_temp as $$
  select ('''' || replace(replace(p_word, '\', '\\'), '''', '''''') || '''' || case when p_prefix then ':*' else '' end)::tsquery
$$;

-- What a word that starts with these letters may be kept as, when that does not start with them itself:
-- "runn" is on its way to "running", kept as "run", and "happy" is kept as "happi". From the third letter on.
-- These endings are the fewest that leave no gap but one letter of "business", "harness" and "freshness" in
-- the 4,000 words this repository's documents use most. Each one more also finds words nobody means.
create or replace function agent_word_stems(p_start text) returns text[]
  language sql immutable set search_path = public, pg_temp as $$
  select array(
    select w.lexeme
      from unnest(to_tsvector('english', (
             select string_agg(p_start || ending, ' ')
               from unnest(case when length(p_start) < 3 then '{""}' else
                 '{"",al,d,e,ed,ent,g,i,ion,ity,l,le,lity,m,n,ng,nt,on,r,s,sly,ss,ted,tion,ty,ul,us,y}'
               end::text[]) ending))) w
     where not starts_with(w.lexeme, p_start))
$$;

-- What was typed, as searchWords (packages/domain/src/messages/search.ts) gives it: whole words, names as
-- the index has them, and the start of the word or name that is still being typed. `whole` asks for the
-- first two and `start` for the last, each null when there is none. The index holds no stop word ("the",
-- "is"), so one counts as there. As the last it is one only behind another word: alone it is the start of a
-- longer one. `marks` are the words to show in what was found: no "the", and what the start is kept as.
create or replace function agent_message_query(p_words text[], p_names text[], p_last text,
                                               out whole tsquery, out start tsquery, out marks text[])
  language plpgsql immutable set search_path = public, pg_temp as $$
declare
  v_word text; v_stem tsquery; v_stems text[] := '{}';
begin
  marks := '{}';
  foreach v_word in array p_words loop
    v_stem := plainto_tsquery('english', v_word);
    continue when numnode(v_stem) = 0;
    marks := marks || v_word;
    whole := case when whole is null then v_stem else whole && v_stem end;
  end loop;
  foreach v_word in array p_names loop
    v_stem := agent_lexeme(v_word, false);
    whole := case when whole is null then v_stem else whole && v_stem end;
  end loop;
  if p_last = '' then return; end if;
  -- A name, or a word with a digit in it, has no stem.
  if p_last !~ '[-[:digit:]]' then
    if whole is not null and numnode(plainto_tsquery('english', p_last)) = 0 then return; end if;
    v_stems := agent_word_stems(p_last);
  end if;
  marks := marks || p_last || v_stems;
  start := agent_lexeme(p_last, true);
  foreach v_word in array v_stems loop
    start := start || agent_lexeme(v_word, false);
  end loop;
end $$;

-- How to read on from p_before: by time (null), which takes p_rows rows or all there are, or with this query
-- for the word index. That one is all that was typed, or the whole words alone, and then the start is looked
-- for in each row: for a start the index reads every entry of every word that begins so, however rare the
-- word beside it is, a second for "webmanifest c" on 3 million messages. So the sizes decide, as Postgres
-- expects them from its statistics. In microseconds, measured there: 1 for a row by time, 3 for a row the
-- index names, and 0.8 for one with a word that begins so. A row with a word and a start counts 12, as
-- Postgres expects 2 to 3 times too few of them: it takes the two for independent of each other. Of a rare
-- word it expects 5 to 10 times too many, so in doubt the whole words go alone. The words of the reader go
-- with it when they leave out two of three rows, as in a small workspace beside a big one, or when it names
-- more than one row in 300: Postgres does not know that nearly all of those are hidden. For fewer they cost
-- more than they save, 10 ms for 3 million rows. What was typed goes in as parameters, so no statement text
-- holds it.
-- It writes nothing, but Postgres lets only a volatile function explain.
create or replace function agent_words_way(p_finds text, p_whole tsquery, p_start tsquery, p_readers tsquery,
                                           p_before timestamptz, p_rows integer) returns tsquery
  language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_all tsquery := case when p_whole is null then p_start when p_start is null then p_whole else p_whole && p_start end;
  v_plan jsonb; v_rows float8[]; v_open float8;
begin
  execute 'explain (format json)
              select 1 from agent_message_words where workspace_id = $1 and finds = $2 and at <= $3
    union all select 1 from agent_message_words where finds = $2 and stems @@ $4
    union all select 1 from agent_message_words where finds = $2 and stems @@ $5
    union all select 1 from agent_message_words where finds = $2 and stems @@ $6
    union all select 1 from agent_message_words where finds = $2 and stems @@ $7'
    into v_plan
    using app_workspace_id(), p_finds, p_before, v_all, v_all && p_readers, coalesce(p_whole, v_all), coalesce(p_start, v_all);
  v_rows := array(select r::float8 from jsonb_path_query(v_plan, '$[0].Plan.Plans[*]."Plan Rows"') r);
  v_open := case when v_rows[3] * 3 < v_rows[2] then v_rows[3] / v_rows[2] else 1 end;
  return (select case when v_open < 1 or way.named * 300 > v_rows[1] then way.query && p_readers else way.query end
            from (values (least(v_rows[1], p_rows), null::tsquery, null),
                         (v_rows[2] * v_open * case when p_whole is null or p_start is null then 3 else 12 end
                            + case when p_start is null then 0 else v_rows[5] * 0.8 end, v_all, v_rows[2]),
                         (case when p_whole is not null and p_start is not null then v_rows[4] * v_open * 3 end, p_whole, v_rows[4])) way(cost, query, named)
           order by way.cost limit 1);
end $$;

-- The key a session belongs to. Asked only for a team agent, which reads what its own key sent or started.
create or replace function agent_session_key(p_session uuid) returns uuid
  language sql stable set search_path = public, pg_temp as $$
  select s.principal_id from agent_sessions s where s.id = p_session
$$;

-- Whether the reader may open message `m`, as its policy has it (agent_messages_app, 421-agent-talks.sql),
-- and agent_may_read there for a person. p_me is the reader's person, p_keys their keys, p_since since when
-- the newest rule holds, and p_own whether they are that person or an agent of theirs (a team agent is
-- neither, and reads with its own keys). A notice is also its audience's: one about a session that turned
-- private stays with the person of that session. A team agent gets one of its person's from before the
-- newest rule only once it is judged since, and none that its person keeps to their own agents
-- (agent_team_reads, 420-agent-messages.sql), or when it went to a session of its own key. No setting and no
-- select of its own: the planner then writes it into the statement that asks, so a talk of many messages
-- pays for no call.
create or replace function agent_message_open(m agent_messages, p_me uuid, p_keys uuid[], p_since timestamptz,
                                              p_own boolean) returns boolean
  language sql stable as $$
  select m.from_person_id = p_me and (p_own or agent_session_key(m.from_id) = app_principal_id())
      or (p_me in (m.from_person_id, m.to_person_id) or m.kind = 'notice' and m.audience_id = p_me)
         and (m.access_keys is null or m.access_keys <@ p_keys)
         and (p_own or agent_team_reads(m.audience_id, m.access_checked_at, p_me, p_since)
              or agent_session_key(m.to_id) = app_principal_id())
      or m.audience_id = m.workspace_id and (m.access_keys is null or m.access_keys <@ p_keys)
         and (p_since is null or m.access_checked_at >= p_since)
$$;

-- Whether the reader may have a row of words (p_id, which finds p_found) that passed its own copy of the
-- rights. agent_words_matching asks it once for each talk, job or note it is about to give, newest first, so
-- only as many are looked up as it takes to fill the page. Its plans are kept: planned again with each
-- search, as its caller's statements are, the three of them cost 8 ms where a search takes 15. A kept plan
-- does not know how large this workspace is, so only the row that is asked about names the workspace: what
-- hangs on it is found by its id, and never by going through all the sessions of a workspace.
--
-- It answers as the board and the log do, and never more than they: by the rows themselves, where the
-- rights are kept. It asks no session. What a session that turned private wrote and got is written into
-- those rows the moment it turns (agent_session_hidden, 428-agent-summaries.sql), for every place alike.
--
-- A message, as its policy has it (agent_message_open).
--
-- A talk, as the board has it: whoever reads its row (agent_talks_app, 421-agent-talks.sql). Somebody
-- outside of it reads all of it or nothing. A person in it keeps it, and finds it by each message they sent
-- or were given and may still open, whatever else is in it. A team agent whose person is in it reads with
-- its own keys, all or nothing (agent_talk_closed), in the order of the policy: that one is asked only
-- where not everybody who holds the talk's keys may read it. By what a model wrote about it only where
-- agent_talk_tells (428-agent-summaries.sql) says so: that rests on every message, and names jobs. With a
-- rule on, a team agent is told as more than one reader are: where its person is alone in a talk, what was
-- written before the rule names that person's jobs, which the agent does not read by then (talkRows in
-- board-rows.ts). It is never told as its person alone is, with or without a rule, and nothing that was
-- written for that person alone (agent_team_told, 420-agent-messages.sql): that names the person's jobs,
-- a private one too. p_id null asks about the talk alone, whatever row names it.
--
-- A job is found by what a model wrote about it, which every member reads once it is open (agent_jobs_app
-- and `told` in board-rows.ts): written from what every member may read, and closed the moment one of its
-- sessions turns private (hide_agent_names). A team agent finds one of its person's as its policy shows it:
-- one whose top session its person keeps to their own agents (agent_own) as anybody else does, and none
-- before something in it is for everybody or of its own key (agent_job_keyed). What was written about a
-- job of its own key rests on what that key may read (jobSummary in summaries.ts), under the rules of
-- that moment: one from before the newest rule finds it nothing until it was written again, by the time
-- its words were written at (agent_job_told, 428-agent-summaries.sql, as `told` in board-rows.ts). With
-- no rule on it finds every one.
create or replace function agent_word_open(p_finds text, p_id uuid, p_found uuid, p_ws uuid, p_me uuid,
                                           p_keys uuid[], p_since timestamptz, p_own boolean) returns boolean
  language plpgsql stable set search_path = public, pg_temp set plan_cache_mode = force_generic_plan as $$
begin
  if p_finds = 'note' then
    return exists (
      select 1 from agent_messages m
       where m.id = p_id and m.workspace_id = p_ws and m.state in ('ready', 'delivered')
         and agent_message_open(m, p_me, p_keys, p_since, p_own));
  end if;
  if p_finds = 'job' then
    return exists (
      select 1 from agent_jobs j
       where j.id = p_found and j.workspace_id = p_ws
         and (j.person_id = p_me
                 and (p_own
                      or ((j.summary_open or num_nonnulls(j.label_enc, j.title_enc, j.now_enc, j.summary_enc) = 0)
                          and (p_since is null or j.access_checked_at >= p_since)
                          and exists (select 1 from agent_sessions s
                                       where s.id = j.id
                                         and (not (s.private or s.limited)
                                              or agent_own(s.person_id, s.principal_id, p_me, app_acts_as())))
                          or agent_session_key(j.id) = app_principal_id()
                             and agent_job_told(j, p_since))
                         and (j.open_messages > 0 or agent_job_keyed(j.id)))
              or j.summary_open and j.open_messages > 0 and (p_since is null or j.access_checked_at >= p_since)));
  end if;
  return coalesce((
    select (k.audience_id = p_ws and (k.access_keys is null or k.access_keys <@ p_keys)
               and (p_since is null or k.access_checked_at >= p_since)
            or p_me = any (k.person_ids) and (p_own or not agent_talk_closed(k.id)))
           and (p_id is null
                or case when p_id = p_found
                        then (p_own or agent_team_told(k.audience_id, k.person_ids, p_me)
                                       and agent_talk_told(null, k.person_ids, k.summarized_at, p_since))
                             and agent_talk_tells(k, p_me, p_keys)
                        else exists (select 1 from agent_messages m
                                      where m.id = p_id and m.talk_id = k.id and m.state in ('ready', 'delivered')
                                        and agent_message_open(m, p_me, p_keys, p_since, p_own)) end)
      from agent_talks k where k.id = p_found and k.workspace_id = p_ws), false);
end $$;

-- The newest talks, jobs or notes (p_finds) with a row that matches and that the caller may read, each once,
-- with its newest such row. The rows come newest first and are read until the page is full, so a common word
-- is done within the first 200. After them comes the cheapest way (agent_words_way): the word index names a
-- rare word's few rows at once. When 3 or more were found by then, reading on by time finds the rest soonest,
-- for 40,000 rows, and for 100,000 more unless the index is cheaper than those. The planner cannot find these
-- steps itself: it does not know that a word is hidden from the reader or only used long ago, and then reads
-- the whole month (1.3 to 2.9 s). Without a sort it reads by time in the index's order, so nothing is read
-- behind the last row that is needed.
create or replace function agent_words_matching(p_finds text, p_whole tsquery, p_start tsquery, p_limit integer)
  returns table (found_id uuid, hit_id uuid, at timestamptz)
  language plpgsql stable security definer
  set search_path = public, pg_temp set plan_cache_mode = force_custom_plan set enable_seqscan = off set enable_sort = off rows 20 as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id(); v_me uuid := message_person();
  v_keys uuid[] := readable_access_keys(); v_since timestamptz := agent_rules_since();
  v_readers tsquery := agent_message_reader_query(v_me, v_keys);
  v_all tsquery := case when p_whole is null then p_start when p_start is null then p_whole else p_whole && p_start end;
  v_at timestamptz := 'infinity'; v_id uuid := 'ffffffff-ffff-ffff-ffff-ffffffffffff';  -- all rows newer than this one are done
  v_rows integer; v_index tsquery; v_seen uuid[] := '{}'; v_shut uuid[] := '{}'; v_hits refcursor; r record;
  v_own boolean := agent_own(v_me, app_acts_as()); v_mine uuid[] := '{}'; v_talks uuid[] := '{}';
begin
  if v_ws is null or v_me is null or v_all is null then return; end if;
  -- The jobs with a session of a team agent's own key: where it has none, nothing is its own, and no row
  -- is asked for one.
  if not v_own then
    v_mine := array(select distinct coalesce(s.job_id, s.root_id) from agent_sessions s
                     where s.workspace_id = v_ws and s.principal_id = app_principal_id());
    -- And the talks those jobs are in: of what its person keeps to their own agents, a team agent reads
    -- what its own key sent or was handed, and every such message is in one of these.
    v_talks := array(select distinct l.talk_id from agent_talk_jobs l
                      where l.workspace_id = v_ws and l.job_id = any (v_mine));
  end if;
  foreach v_rows in array array[200, 3000, 10000, 30000, 100000, null] loop
    continue when v_rows > 3000 and cardinality(v_seen) < 3;
    if v_rows is null or v_rows = 100000 or v_rows = 3000 and cardinality(v_seen) < 3 then
      v_index := agent_words_way(p_finds, p_whole, p_start, v_readers, v_at, v_rows);
    end if;
    open v_hits no scroll for execute 'select h.found_id, h.id, h.at from (' || case when v_index is null then '
        select * from agent_message_words
         where workspace_id = $1 and finds = $2 and (at, id) < ($3, $4) order by at desc, id desc limit $5' else '
        select * from agent_message_words where finds = $2 and stems @@ $6 offset 0' end || ') h
       where h.workspace_id = $1 and h.stems @@ $7 and h.found_id <> all ($8)
         -- The copy this row holds of what the policies say (421-agent-talks.sql). A person in it reads a message
         -- while they hold every key it has, and what they sent always. The summary of their job is theirs
         -- alone unless it is open. A team agent counts as its person and reads with its own keys: of these
         -- two it gets what its own key sent or started ($12 is true for a person and their agents). And of what
         -- that person has from before the newest rule only what its own key was handed, and the summary of a
         -- talk with a job of its own key in it ($13) or of one of copies: right after a new rule that leaves
         -- out here what agent_word_open would else be asked about row by row, a talk at a time. And nothing
         -- that its person keeps to their own agents but what its own key sent or was handed
         -- (agent_team_reads, 420-agent-messages.sql): where that person works in private folders, those
         -- rows would be asked about one by one as well. Such a row of a talk is left out by the talks of
         -- its own jobs ($14), which are read once: without that, each of them asked for its message. A row with a
         -- person as audience is for that person too: a notice about a session of theirs that turned private.
         -- The sessions of its own key are read once for a statement, and not for each row again.
         and ($12 or h.audience_id is distinct from $9 or $2 <> ''talk'' or h.found_id = any ($14))
         and ($9 = any (h.person_ids)
                 and ((h.access_keys <@ $10 or h.access_keys is null and ($2 <> ''job'' or h.audience_id = $1))
                         and ($12 or agent_team_reads(h.audience_id, h.access_checked_at, $9, $11)
                              or $2 <> ''job'' and $9 = h.person_ids[2] and $13 <> ''{}''
                                 and (select m.to_id from agent_messages m where m.id = h.id) in
                                     (select s.id from agent_sessions s where s.workspace_id = $1 and s.principal_id = app_principal_id()))
                      or $2 = ''talk'' and h.id = h.found_id
                         and ($12 or agent_team_reads(h.audience_id, h.access_checked_at, $9, $11)
                              or exists (select 1 from agent_talks k
                                          where k.id = h.found_id
                                            and (k.job_ids && $13 or k.text_hash is not null and k.pair_low is null)))
                      or ($2 = ''job'' or $9 = h.person_ids[1])
                         and ($12 or $13 <> ''{}''
                                     and case when $2 = ''job'' then h.id
                                              else (select m.from_id from agent_messages m where m.id = h.id) end in
                                         (select s.id from agent_sessions s where s.workspace_id = $1 and s.principal_id = app_principal_id())))
              or h.audience_id = $9 and $2 <> ''job'' and (h.access_keys is null or h.access_keys <@ $10)
                 and ($12
                      or $13 <> ''{}''
                         and (select m.to_id from agent_messages m where m.id = h.id) in
                             (select s.id from agent_sessions s where s.workspace_id = $1 and s.principal_id = app_principal_id()))
              or h.audience_id = $1 and (h.access_keys is null or h.access_keys <@ $10)
                 and ($11 is null or h.access_checked_at >= $11))
       order by h.at desc, h.id desc'
      using v_ws, p_finds, v_at, v_id, v_rows, v_index, v_all, v_seen || v_shut, v_me, v_keys, v_since, v_own, v_mine, v_talks;
    while cardinality(v_seen) < p_limit loop
      -- One at a time: a for loop asks for 50, and reads on to find them.
      fetch v_hits into r;
      exit when not found;
      continue when r.found_id = any (v_seen) or r.found_id = any (v_shut);
      -- Asked where the rights are kept, for what passed the copy alone. A talk can be closed for one row,
      -- its summary or a message, and open by another: somebody in it finds it by what is theirs. Closed
      -- whatever row names it, it is not asked about again.
      if not agent_word_open(p_finds, r.id, r.found_id, v_ws, v_me, v_keys, v_since, v_own) then
        if r.id <> r.found_id and not agent_word_open(p_finds, null, r.found_id, v_ws, v_me, v_keys, v_since, v_own) then
          v_shut := v_shut || r.found_id;
        end if;
        continue;
      end if;
      v_seen := v_seen || r.found_id;
      found_id := r.found_id; hit_id := r.id; at := r.at; return next;
    end loop;
    close v_hits;
    exit when cardinality(v_seen) >= p_limit or v_index is not null or v_rows is null;
    select w.at, w.id into v_at, v_id from agent_message_words w
     where w.workspace_id = v_ws and w.finds = p_finds and (w.at, w.id) < (v_at, v_id)
     order by w.at desc, w.id desc offset v_rows - 1 limit 1;
    exit when not found;
  end loop;
end $$;

revoke execute on function agent_lexeme(text, boolean), agent_word_stems(text), agent_message_query(text[], text[], text),
  agent_words_way(text, tsquery, tsquery, tsquery, timestamptz, integer), agent_session_key(uuid),
  agent_message_open(agent_messages, uuid, uuid[], timestamptz, boolean),
  agent_word_open(text, uuid, uuid, uuid, uuid, uuid[], timestamptz, boolean),
  agent_words_matching(text, tsquery, tsquery, integer) from public;
grant execute on function agent_lexeme(text, boolean), agent_word_stems(text), agent_message_query(text[], text[], text),
  agent_words_matching(text, tsquery, tsquery, integer) to onebrain_app;
