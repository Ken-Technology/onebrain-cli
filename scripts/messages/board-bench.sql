-- The data of board-bench.ts, which replaces :small, :messages, :old and :s and runs one part after the
-- other: the generator the design of the search was measured with (DEV-33784), on the tables of
-- 421-agent-talks.sql. Every value comes from a hash of its number, so a run repeats exactly.

-- part plan
create function h(i bigint, k int) returns float8 language sql immutable parallel safe as
  $$ select (hashint8extended(i, k) & 4503599627370495) / 4503599627370496.0::float8 $$;
create function u(p text, i bigint) returns uuid language sql immutable parallel safe as $$ select md5(p || i)::uuid $$;
-- The rank of a word: its chance is about (rank + 20)^-1.3 over 20,000 words.
create function rk(x float8) returns int language sql immutable parallel safe as
  $$ select 1 + floor(power(power(20::float8, -0.3) - x * (power(20::float8, -0.3) - power(20020::float8, -0.3)), -1/0.3) - 20)::int $$;
-- 20,000 stems: this repository's own by how often they occur, then compounds of two of them (rare ones).
create unlogged table vocab as
with s as (select l.lexeme as stem, sum(n) n from raw, unnest(to_tsvector('english', w)) l where length(l.lexeme) > 1 group by 1),
r as (select stem, row_number() over (order by n desc, stem) r from s),
c as (select distinct on (stem) stem, g from generate_series(1, 30000) g,
        lateral (select a.stem || b.stem as stem from r a, r b where a.r = 20 + (h(g, 1) * 2500)::int and b.r = 20 + (h(g, 2) * 2500)::int) x
       where not exists (select 1 from r where r.stem = x.stem) order by stem, g)
select stem, row_number() over (order by p, o)::int as r from (
  select stem, 1 p, r o from r where r <= 9000 union all select stem, 2, g from c) x order by p, o limit 20000;
create unique index on vocab (r);
create function some_words(i bigint, k int, n int) returns text language sql stable parallel safe as
  $$ select string_agg(v.stem, ' ') from generate_series(1, n) g join bench.vocab v on v.r = bench.rk(bench.h(i, k + g)) $$;
-- Workspace 0 is the large one. The others hold 100 to 5,000 messages, more small than large. And 5000 is a
-- second large one, with 100,000 routine notes beside 3 million messages: the words it uses most are among
-- the rarest of the others, and what they use most it wrote a dozen times in its 30 days (function wr).
create table ws as select g as n, u('w', g) as id, case when g = 0 then :messages + :old else round(100 * power(50, h(g, 3)))::int end as msgs
  from generate_series(0, :small) g union all select 5000, u('w', 5000), round(:messages * 0.0367)::int;
create function wr(ws int, r int) returns int language sql immutable parallel safe as
  $$ select case when ws = 5000 then 1 + (r + 9999) % 20000 else r end $$;
insert into organizations (id, name) values (u('o', 0), 'bench');
insert into workspaces (id, organization_id, name, slug, agent_messages) select id, u('o', 0), 'w' || n, 'w' || n, true from ws;
-- 8 people in the large workspace and 3 in the others. Person 8 is new: in no message, and no rule admits them.
create table person as select n as ws, p, u('p' || n || '.', p) as id from ws, generate_series(0, 8) p where n = 0 or p < 3;
insert into principals (id, kind, display_name, email) select id, 'user', 'p' || ws || '.' || p, 'p' || ws || '.' || p || '@example.test' from person;
insert into workspace_members (workspace_id, principal_id, role) select u('w', ws), id, 'editor' from person;
-- 4 rules: people 0 to 3 pass the first, only person 7 the others.
insert into access_rules (id, workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
select u('r', g), u('w', 0), '\x00', 'active', case when g = 1 then (select array_agg(id) from person where ws = 0 and p < 4) else array[u('p0.', 7)] end,
       u('p0.', 0), '2000-01-01' from generate_series(1, 4) g;
-- One row for each message, in the order of time: in workspace 0 the newest :messages are the last 30 days.
create table clock as select date_trunc('minute', now()) as at;
create function pj(j int) returns int language sql immutable parallel safe as    -- the job's person
  $$ select floor(bench.h(j, 17) * case when j < 1000000 then 8 else 3 end)::int $$;
create function priv(j int) returns boolean language sql immutable parallel safe as $$ select bench.h(j, 16) < 0.05 $$;
create function tj(t int, k int) returns int language sql immutable parallel safe as  -- a talk's job
  $$ select case when t < 1000000 then (t * 86.667 / 75)::int + (bench.h(t, k) * 250)::int
                 else t - t % 1000 + (bench.h(t, k) * (t % 1000 + 1) * 2)::int end $$;
create unlogged table a as select g::bigint as i, 0 as ws, (select at from clock) - (:messages + :old - g) * interval '30 days' / :messages as at,
         (g / 75 + (h(g, 10) * 250)::int)::int as j,
         case when h(g, 11) < 0.08 then greatest(0, (g / 86.667)::int - (h(g, 12) * 3)::int) end as t
    from generate_series(1::bigint, :messages + :old) g;
insert into a select 20000000 + row_number() over (), n, (select at from clock) - (1 - (k + h(k, n)) / (msgs + 1)) * interval '30 days',
         1000000 + n * 1000 + k / 40, case when h(k, n + 5000) < 0.08 then 1000000 + n * 1000 + k / 87 end
    from ws, lateral generate_series(0, msgs - 1) k where n > 0;
create unlogged table m as
with b as (select a.*, tj(t, 13) as ja, case when h(t, 14) < 0.5 then tj(t, 15) else tj(t, 13) end as jb0 from a),
c as (select b.*, case when priv(ja) or priv(jb0) then ja else jb0 end as jb from b),
d as (select c.*, case when t is null then j when h(i, 22) < 0.5 then ja else jb end as jf, case when t is null then j when h(i, 22) < 0.5 then jb else ja end as jt from c)
select i, ws, at, t, jf, (h(i, 23) * 3.99)::int % 4 as kf, jt, case when h(i, 23) < 0.25 or jf <> jt then 0 else 1 + (h(i, 24) * 2.99)::int % 3 end as kt,
       pj(jf) as pf, pj(jt) as pt, priv(jf) as private,
       case when ws = 0 and h(i, 18) < 0.03 then 1 + floor(h(i, 19) * 4)::int end as rule,
       case when t is null then 'note' when h(i, 20) < 0.35 then 'question' when h(i, 20) < 0.65 then 'answer' else 'note' end as kind,
       10 + (h(i, 21) * 50)::int as n
  from d order by at;
drop table a;
create index m_at on m (at);
analyze;
-- What agent_messages holds of each, but its text, as a line for COPY.
create view message as
select m.*, concat_ws(E'\t', u('m', i), u('w', ws), kind, case when at > c.now - interval '20 min' then 'ready' else 'delivered' end,
       u('s', jf * 10::bigint + kf), u('p' || ws || '.', pf), u('s', jt * 10::bigint + kt), u('p' || ws || '.', pt),
       case when kind = 'question' then 'q' || i else '\N' end, case when kind = 'answer' then u('m', i - 1)::text else '\N' end,
       at, at, at + interval '1 s', case when kind = 'question' and h(i, 25) < 0.8 then (at + interval '1 min')::text else '\N' end,
       coalesce(u('t', t)::text, '\N'), case when t is null then u('s', jf * 10::bigint)::text else '\N' end,
       audience, coalesce('{' || u('r', rule) || '}', '\N'), at) as line
  from (select m.*, case when private then u('p' || ws || '.', pf) else u('w', ws) end as audience from m) m, (select at as now from clock) c;

-- part old
-- The messages without text: a quarter of them, for one of 4 sessions side by side.
select line || E'\t\\N' as message from message, (select at - interval '30 days' as upto, interval '30 days' * :old / :messages as span from clock) c
 where at < upto - span * (1 - (:s + 1) / 4.0) and at >= case when :s = 0 then '-infinity' else upto - span * (1 - :s / 4.0) end order by at;

-- part new
-- A quarter of those with text, and their words, as wordsAndNames in packages/domain/src/messages/stems.ts
-- makes them. Of n words 3 in 5 are no stop words. Beside them: 2 of the job's 8 topic words, in 45% one of
-- the job's 5 files (its parts, and each two side by side), in 40% one of its 4 function names (whole and
-- parts), in 25% its issue and pull request number. And words for the readers' tests: one in every
-- private message, one in every private message of a person, one in every message under rules 2 to 4, each
-- also in a few that everyone may read. And marigold: in 30% of the messages of 3 days, 24 to 27 days ago.
select u('m', i) as id, u('w', ws) as workspace, array_to_string(w.a, ' ') as text, line as message,
       concat_ws(E'\t', u('m', i), u('w', ws), case when t is null then 'note' else 'talk' end, coalesce(u('t', t), u('m', i)), at, audience,
         people, coalesce(keys::text, '\N'), at,
         array_to_tsvector(w.a) || case when private or rule is not null then agent_message_readers(u('w', ws), audience, people, keys, at)
                                        else array_to_tsvector(array[' to ' || u('w', ws)]) end) as words
  from (select m.*, array[u('p' || ws || '.', pf), u('p' || ws || '.', pt)] as people, case when rule is not null then array[u('r', rule)] end as keys from message m) m,
  lateral (select array_agg(distinct x) as a from (
    select v.stem as x from generate_series(1, n * 3 / 5) g join vocab v on v.r = wr(m.ws, rk(h(m.i, 100 + g)))
    union all select v.stem from generate_series(1, 2) g join vocab v on v.r = wr(m.ws, 200 + (h(m.jf, 200 + (h(m.i, 170 + g) * 7.99)::int) * 7800)::int)
    union all select y from (select v.stem s, d, e from (select (h(m.jf, 220 + (h(m.i, 180) * 4.99)::int) * 4000)::int f) q
                join vocab v on v.r = 300 + q.f, lateral (select (array['src','app','lib','test','ui','jobs','db','mail'])[1 + q.f % 8] d,
                  (array['ts','tsx','sql','md'])[1 + q.f % 4] e) p) z,
              lateral unnest(array[z.d || '-' || z.s, z.s || '-' || z.e, z.s, z.d, z.e]) y where h(m.i, 181) < 0.45
    union all select y from (select v1.stem s1, v2.stem s2 from (select (h(m.jf, 230 + (h(m.i, 182) * 3.99)::int) * 6000)::int f) q
                join vocab v1 on v1.r = 20 + q.f % 1500 join vocab v2 on v2.r = 20 + (q.f * 7) % 3000) z,
              lateral unnest(array[z.s1 || z.s2, z.s1, z.s2]) y where h(m.i, 183) < 0.4
    union all select y from unnest(array['dev-' || 10000 + m.jf % 1000000, (10000 + m.jf % 1000000)::text]) y where h(m.i, 184) < 0.25
    union all select 'zephyrin' where m.private or h(m.i, 185) < 0.00001
    union all select 'kestrel' || m.pf where m.private or h(m.i, 186) < 0.00001
    union all select 'salari' where m.rule > 1 or h(m.i, 187) < 0.00001
    union all select 'marigold' where m.at between (select at from clock) - interval '27 days' and (select at from clock) - interval '24 days' and h(m.i, 188) < 0.3
  ) y) w, (select at - interval '30 days' as since from clock) c
 where at >= since + interval '30 days' * :s / 4.0 and at < case when :s = 3 then 'infinity' else since + interval '30 days' * (:s + 1) / 4.0 end order by at;

-- part jobs
create unlogged table job as
select ws, j, min(at) as a, max(at) as b, count(*) as n, count(*) filter (where t is null) as notes, max(at) filter (where t is null) as note_at,
       count(*) filter (where open) as open_n, count(*) filter (where open and t is null) as open_notes, max(at) filter (where open) as open_at,
       max(at) filter (where open and t is null) as open_note_at, pj(j) as p, u('s', j * 10::bigint) as id
  from (select ws, jf as j, at, t, not private and rule is null as open from m
        union all select ws, jt, at, t, not private and rule is null from m where jt <> jf) x group by ws, j;
insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, parent_id, harness, client_session, client_agent, repo, branch, private, state, started_at, seen_at)
select u('s', j * 10::bigint + k), u('w', ws), 'a' || j || case when k > 0 then '.' || k else '' end, u('p' || ws || '.', p), u('p' || ws || '.', p), id, id,
       case when k > 0 then id end, 'claude-code', 'c' || j, case when k > 0 then k::text else '' end, 'acme-app', 'b' || j, priv(j),
       case when b > (select at from clock) - interval '1 hour' then 'working' else 'ended' end, a, b
  from job, generate_series(0, 3) k;
create unlogged table talk as
select ws, t, u('t', t) as id, min(at) as a, max(at) as b, count(distinct i) as n, array_agg(distinct u('r', rule)) filter (where rule is not null) as keys,
       array_agg(distinct u('s', x * 10::bigint)) as jobs, array_agg(distinct u('p' || ws || '.', pj(x))) as people, bool_or(priv(x)) as private
  from (select ws, t, i, at, rule, jf as x from m where t is not null union all select ws, t, i, at, rule, jt from m where t is not null) y group by ws, t;
analyze job; analyze talk;

-- part job summaries
select id, u('w', ws) as workspace, some_words(j, 300, 2) as label, some_words(j, 310, 6) as title, some_words(j, 320, 4) as now, some_words(j, 330, 40) as summary,
       concat_ws(E'\t', id, u('w', ws), u('p' || ws || '.', p), n, notes, b, coalesce(note_at::text, '\N'), open_n, open_notes, coalesce(open_at::text, '\N'),
                 coalesce(open_note_at::text, '\N'), b, n, open_n > 0) as line,
       concat_ws(E'\t', id, u('w', ws), 'job', id, b, audience, array[person], '\N', b, agent_message_readers(u('w', ws), audience, array[person], null, b)) as who
  from (select job.*, u('p' || ws || '.', p) as person, case when open_n > 0 then u('w', ws) else u('p' || ws || '.', p) end as audience from job) j order by b;

-- part talk summaries
select id, u('w', ws) as workspace, some_words(t, 300, 8) as title, some_words(t, 310, 20) as detail,
       concat_ws(E'\t', id, u('w', ws), state, b, audience, cardinality(jobs) > 1, jobs, people, coalesce(keys::text, '\N'), b, n, a, b,
                 case when state = 'needs' then people[1]::text else '\N' end, case when state = 'needs' then 'unanswered' else '\N' end) as line,
       concat_ws(E'\t', id, u('w', ws), 'talk', id, b, audience, people, coalesce(keys::text, '\N'), b, agent_message_readers(u('w', ws), audience, people, keys, b)) as who
  from (select talk.*, case when private then people[1] else u('w', ws) end as audience,
               case when h(t, 50) < 0.01 then 'needs' when h(t, 50) < 0.04 then 'waiting' when h(t, 50) < 0.25 then 'open' else 'settled' end as state from talk) t order by b;

-- part talk jobs
-- What the triggers of agent_talks write (agent_talks_jobs, 421-agent-talks.sql), for one eighth of the talks.
insert into agent_talk_jobs (talk_id, job_id, workspace_id, person_id, shelf, needs_person_id, last_at, shut, access_checked_at,
                             seen_at, seen_own, seen_keys, seen_state, seen_state_at, seen_shelf)
select t.id, l.job_id, t.workspace_id, l.person_id, agent_talk_shelf(t.state, t.crosses),
       case when t.state = 'needs' then t.needs_person_id end, t.last_at, agent_talk_shut(t), t.access_checked_at,
       s.at, coalesce(s.own, true), s.keys, t.state, t.state_at, agent_talk_shelf(t.state, t.crosses)
  from agent_talks t cross join lateral agent_talk_links(t) l
       left join lateral agent_talk_seen(t.id, t.workspace_id, l.person_id,
         (select max(r.activated_at) from access_rules r where r.workspace_id = t.workspace_id and r.state = 'active')) s on true
 where t.messages > 0 and abs(hashtext(t.id::text)::bigint) % 8 = :s;
