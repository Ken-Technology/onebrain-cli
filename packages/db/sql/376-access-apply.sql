-- DEV-32619: what the job of an access rule needs beside its tables and keys (370 to 372). The job
-- judges old memories for the preview, hides what a rule covers once it is on, and opens what waited
-- for one that is gone (packages/domain/src/access-rules/apply.ts). Safe to run again.
--
-- The loop reads the rules and never writes them. What it may change of one is here, and only one way:
-- how far its job is, a preview is done, a rule that is on is applied. No job switches a rule on, or
-- changes whom it admits.

-- One write of the rules at a time in a workspace (lockRules, packages/domain/src/access-rules/lock.ts).
-- False when whoever writes memories holds the lock for p_wait_ms: everybody who comes after a
-- waiting one waits behind it, so it steps aside, lets them pass and the caller tries again, each
-- time a little longer. The wait ends with the function, as its own setting does.
-- False as well, at once and with nothing locked, for any workspace but the transaction's own, and for
-- somebody who is not a member of that one: held, the lock stops every save there. So a workspace that is
-- not theirs answers as one that does not exist. Whether a member may change a rule, the policy says.
drop function if exists access_rules_lock(uuid);
create or replace function access_rules_lock(p_workspace uuid, p_wait_ms integer) returns boolean
language plpgsql volatile set search_path = public, pg_temp set lock_timeout = '250ms' as $$
begin
  if p_workspace is distinct from app_workspace_id() then
    return false;
  end if;
  -- The loop's agent is no member: withLoop chose its workspace.
  if current_user = 'onebrain_app' then
    if not exists (select 1 from workspace_members m
                    where m.workspace_id = p_workspace and m.principal_id = app_principal_id()) then
      return false;
    end if;
  end if;
  perform set_config('lock_timeout', greatest(p_wait_ms, 1)::text || 'ms', true);
  perform pg_advisory_xact_lock(hashtextextended('access-rules:' || p_workspace::text, 0));
  return true;
exception when lock_not_available then
  return false;
end $$;

-- The words of a rule's sentence that p_most memories hold at most, as one query for any of them; null
-- when there is none. Names above all: every memory with one is judged, near the sentence or not. A
-- word that many hold says little about one of them. A definer, as chunks_matching
-- (304-search-words-ranked.sql): under a policy the text index is not used, and the count would read
-- every chunk of the workspace.
drop function if exists access_rule_words(text, integer[], integer, integer);
create or replace function access_rule_words(p_sentence text, p_most integer) returns tsquery
  language sql stable security definer set search_path = public, pg_temp as $$
  select string_agg(quote_literal(t.word), ' | ')::tsquery
    from unnest(tsvector_to_array(to_tsvector('english', p_sentence))) as t(word)
   where (select count(*) from (
            select 1 from chunks c
             where c.workspace_id = (select app_workspace_id()) and c.owner_kind = 'memory'
               and c.search @@ plainto_tsquery('simple', t.word)
             limit p_most + 1) held) between 1 and p_most
$$;

-- What the job of a rule notes about its own way, so that the next one goes on from there. None of it
-- changes what the rule hides. Null leaves a value as it is. False, and nothing noted, when the rule is
-- not in p_state any more: whoever switched it on had the walk begin again, and a job that began before
-- that would say it is further.
--   p_distance         the look goes further out: the walk begins again, and so does the sample
--   p_embedder_failed  it waits for the embedder, or not any more
--   p_after            the last memory the walk came to
--   p_walked           the walk is through the whole workspace
drop function if exists access_rule_progress(uuid, integer[], boolean, boolean);
drop function if exists access_rule_progress(uuid, double precision, boolean, uuid, boolean);
create or replace function access_rule_progress(
  p_rule uuid, p_state text, p_distance double precision, p_embedder_failed boolean, p_after uuid,
  p_walked boolean
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  update access_rules r
     set preview_distance = coalesce(p_distance, r.preview_distance),
         sampled_from = case when p_distance is null then r.sampled_from else clock_timestamp() end,
         embedder_failed_at = case p_embedder_failed
                                when true then coalesce(r.embedder_failed_at, clock_timestamp())
                                when false then null
                                else r.embedder_failed_at end,
         walk_after = case when p_distance is null then coalesce(p_after, r.walk_after) end,
         walked_at = case when p_walked then clock_timestamp()
                          when p_distance is null then r.walked_at end
   where r.workspace_id = app_workspace_id() and r.id = p_rule and r.state = p_state
     and r.state <> 'removed';
  return found;
end $$;

-- The look of a rule is done: the rule covers nothing of what is farthest out, nor of a random sample of
-- the rest. A draft's, or that of a rule that was switched on while its preview still looked. p_all:
-- there is no rest, so whoever looks again looks at everything too.
drop function if exists access_rule_previewed(uuid);
drop function if exists access_rule_previewed(uuid, boolean);
create or replace function access_rule_previewed(p_rule uuid, p_state text, p_all boolean)
  returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  update access_rules r
     set previewed_at = clock_timestamp(),
         preview_distance = case when p_all then 2 else r.preview_distance end
   where r.workspace_id = app_workspace_id() and r.id = p_rule and r.state = p_state
     and r.state <> 'removed' and r.preview_started_at is not null and r.previewed_at is null;
  return found;
end $$;

-- A rule that is on hides every memory it covers now. Only here does the rule it replaces go, so at no
-- moment is something open that either of them covers. The caller holds the lock of the workspace's
-- rules (lockRules, packages/domain/src/access-rules/lock.ts) and wrote its audit events before.
create or replace function access_rule_applied(p_rule uuid) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_old uuid;
begin
  update access_rules r set applied_at = clock_timestamp()
   where r.workspace_id = v_ws and r.id = p_rule and r.state = 'active' and r.applied_at is null
  returning r.replaces_id into v_old;
  if not found then
    return false;
  end if;
  update access_rules r set state = 'removed', removed_at = clock_timestamp()
   where r.workspace_id = v_ws and r.id = v_old and r.state = 'active';
  return true;
end $$;

-- What GET access-rules/{id}/preview counts, for an admin; zeros for anyone else. A definer, as
-- access_rules_covered(): the admin may not read every memory the rule would hide. Numbers only.
--   hides    the memories it would hide: those it covers, and those the model could not tell about
--   unsure   of them, the ones the person they came from would see alone, until somebody decides. Not
--            one that is under another rule: it gets this one beside it, as if it were covered
--   nobody   of those, the ones not even that person would see: nobody knows who it is, or they do
--            not pass a rule a person put the memory under. What a team agent saved goes by the
--            person an admin gave it (377-agent-person-keys.sql), and is one of these without one
--            An estimate from the first exact_below() has none when they come later: then all are asked
--   opens    what removing it would open. For a new wording, what only the old one hides
--   already  of what a new wording would hide, what the old one hides now
--   judged, sampled: the random sample of now, how many and how many of them it covers. The ones
--            before it are counted as any other: the preview went on past them
--   looked   every memory that was looked at, also once the rule is on and its look goes on
--   quick    of those, the ones only the quick look was at. As they are, with nothing asked of their
--            memories: there may be a million, and a page asks every five seconds
--
-- hides and opens are exact below exact_below() and an estimate from there on (369-counts.sql). unsure,
-- nobody and already are parts of the memories hides asks about, and estimates when it is one. looked and
-- quick are counted in the index below alone, which also gives the preview the models' names
-- (modelsOf, packages/domain/src/access-rules/preview.ts).
select onebrain_deploy.index($ddl$
create index if not exists access_rule_hits_look_idx on access_rule_hits
  (workspace_id, rule_id, quick, model)
$ddl$);
-- Of these memories, which the model could not tell about, the ones that the person they came from would see
-- alone until somebody decides, and whether even that person would (seen). One under another rule is not
-- among them. The person is memory_access_person's (371-access-keys.sql), here for all of them in one go:
-- one call for each took 2 ms and more, as Postgres plans the functions inside it anew every time. For
-- access_rule_preview, as its owner.
create or replace function access_unsure_seen(p_memories uuid[])
  returns table (memory_id uuid, seen boolean)
  language sql stable set search_path = public, pg_temp as $$
  with active as materialized (
    select r.id, r.principal_ids, r.group_ids from access_rules r
     where r.workspace_id = app_workspace_id() and r.state = 'active'
  ), alone as materialized (
    select m.id, m.access_keys, m.source_item_id, m.on_behalf_of, m.author_principal_id, a.person_id
      from unnest(p_memories) as asked (id)
      join memories m on m.workspace_id = app_workspace_id() and m.id = asked.id
                     and m.status in ('unreviewed', 'accepted')
                     and (m.valid_to is null or m.valid_to > now())
      join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
                  and n.visibility::text <> 'private'
      left join memory_access a on a.memory_id = m.id
     where a.state = 'overruled'
        or not exists (select 1 from active r where r.id = any (m.access_keys))
  ), wrote as materialized (  -- a team has few writers: whom each stands for, once
    select w.on_behalf_of, w.author_principal_id,
           memory_came_from(app_workspace_id(), null, w.on_behalf_of, w.author_principal_id) as id
      from (select distinct o.on_behalf_of, o.author_principal_id from alone o) w
  ), came as (
    select o.id, o.access_keys,
           coalesce(
             (select nullif(k, '00000000-0000-0000-0000-000000000000') from unnest(o.access_keys) as k
               where not exists (select 1 from access_rules r where r.id = k) limit 1),
             o.person_id, s.captured_by, s.owner_principal_id, w.id) as person
      from alone o
      left join source_items s on s.workspace_id = app_workspace_id() and s.id = o.source_item_id
      left join wrote w on w.on_behalf_of is not distinct from o.on_behalf_of
                       and w.author_principal_id is not distinct from o.author_principal_id
  )
  select c.id, person.id is not null and not exists (
           select 1 from active r
            where r.id = any (c.access_keys) and person.id <> all (r.principal_ids)
              and not exists (select 1 from group_members g
                               where g.workspace_id = app_workspace_id()
                                 and g.group_id = any (r.group_ids) and g.principal_id = person.id))
    from came c
    left join principals p on p.id = c.person
   cross join lateral (
     select case when p.kind = 'agent' and p.owner_kind = 'workspace' then p.person_principal_id
                 else c.person end as id) person
$$;
drop function if exists access_rule_preview(uuid);
create or replace function access_rule_preview(p_rule uuid)
  returns table (hides integer, unsure integer, nobody integer, opens integer, judged integer,
                 sampled integer, looked integer, quick integer, already integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  with rule as (
    select r.id, r.workspace_id, r.state, r.replaces_id, r.sampled_from,
           case when r.state = 'active' then r.id else r.replaces_id end as goes
      from access_rules r
     where r.workspace_id = app_workspace_id() and r.id = p_rule and access_rules_admin()
  ), said as (
    select h.quick, count(*) as n
      from rule join access_rule_hits h on h.workspace_id = rule.workspace_id and h.rule_id = rule.id
     group by h.quick
  ), verdict as materialized (
    select h.memory_id, h.workspace_id, h.covered, h.unsure, rule.replaces_id,
           h.sampled and h.created_at >= coalesce(rule.sampled_from, '-infinity') as sampled
      from rule
      join access_rule_hits h on h.workspace_id = rule.workspace_id and h.rule_id = rule.id
     where rule.state = 'draft' and not h.quick and (h.covered or h.unsure or h.sampled)
  ), hiding as materialized (
    select v.*, row_number() over (partition by v.unsure order by v.memory_id) as nth,
           count(*) over (partition by v.unsure) as total
      from verdict v where v.covered or v.unsure
  ), hit as materialized (
    select kind.unsure, found.*
      from (values (true), (false)) as kind (unsure)
     cross join lateral (
       select h.memory_id, h.nth, h.total,
              coalesce(h.replaces_id = any (m.access_keys), false) as already
         from hiding h
        cross join lateral (
          select l.access_keys
            from memories l
            join nodes n on n.workspace_id = l.workspace_id and n.id = l.folder_node_id
                        and n.visibility::text <> 'private'
           where l.id = h.memory_id and l.status in ('unreviewed', 'accepted')
             and (l.valid_to is null or l.valid_to > now())
          offset 0) m
        where h.unsure = kind.unsure
        limit exact_below()) found
  ), alone as materialized (
    select o.seen from access_unsure_seen(array(select h.memory_id from hit h where h.unsure)) o
  ), part as (
    -- How many memories each one found stands for: one, until there are more than were asked about.
    select h.unsure, counted(count(*), max(h.nth), max(h.total))::numeric / count(*) as stands_for
      from hit h group by h.unsure
  ), picked as (
    select v.covered
      from verdict v
     cross join lateral (
       select 1 from memories l
         join nodes n on n.workspace_id = l.workspace_id and n.id = l.folder_node_id
                     and n.visibility::text <> 'private'
        where l.id = v.memory_id and l.status in ('unreviewed', 'accepted')
          and (l.valid_to is null or l.valid_to > now())
       offset 0) m
     where v.sampled
  ), going as materialized (
    -- What the rule that goes hides, as access_rule_alone (372-access-rules.sql) finds it, less what the
    -- new wording hides. First by the rows, which say it of all but a few that a person decided about.
    select rule.goes, a.memory_id, row_number() over (order by a.memory_id) as nth,
           count(*) over () as total
      from rule
      join memory_access a on a.workspace_id = rule.workspace_id
                          and a.state in ('ruled', 'overruled') and rule.goes = any (a.rule_ids)
     where (a.state = 'overruled' or not exists (
             select 1 from unnest(a.rule_ids) as k
              where k <> rule.goes
                and not exists (select 1 from access_rules r
                                 where r.workspace_id = a.workspace_id and r.id = k
                                   and r.state = 'removed')))
       and not exists (select 1 from hiding h where h.memory_id = a.memory_id)
  ), opening as (
    select g.nth, g.total
      from going g
     cross join lateral (
       select l.access_keys from memories l
        where l.id = g.memory_id and l.status in ('unreviewed', 'accepted')
          and (l.valid_to is null or l.valid_to > now())
       offset 0) m
     where g.goes = any (m.access_keys)
       and not exists (select 1 from unnest(m.access_keys) as k
                        where k <> g.goes
                          and not exists (select 1 from access_rules r
                                           where r.workspace_id = app_workspace_id() and r.id = k
                                             and r.state = 'removed'))
     limit exact_below()
  )
  select coalesce((select sum(p.stands_for) from hit h join part p on p.unsure = h.unsure), 0)::integer,
         coalesce((select sum(p.stands_for) from alone join part p on p.unsure), 0)::integer,
         (select case
            when exists (select 1 from alone o where not o.seen)
              then (select sum(p.stands_for) from alone o join part p on p.unsure where not o.seen)
            when (select count(*) from hit h where h.unsure) < exact_below() then 0
            else (select count(*)
                    from access_unsure_seen(array(select h.memory_id from hiding h where h.unsure)) o
                   where not o.seen) end)::integer,
         (select counted(count(*), max(o.nth), max(o.total)) from opening o),
         (select count(*) from picked)::integer,
         (select count(*) from picked p where p.covered)::integer,
         coalesce((select sum(s.n) from said s), 0)::integer,
         coalesce((select sum(s.n) from said s where s.quick), 0)::integer,
         coalesce((select sum(p.stands_for) from hit h join part p on p.unsure = h.unsure
                    where h.already), 0)::integer
$$;

-- The memories with access keys that the caller can read, by folder, status and kind: what memory_counts
-- leaves out (372-memory-counts-open.sql), for GET memories/counts and GET tree. A definer for its
-- speed alone: under the policies each row of memory_access asks for its memory a second time, and a
-- rule that hides 50,000 made both routes take most of a second. So it says what memories_app
-- (371-access-keys.sql) says, a folder they read and every key held, and counts no more than their
-- own list. Without p_statuses nothing is counted. A memory in a private place has no keys.
create or replace function keyed_memory_counts(p_statuses text[])
  returns table (folder_node_id uuid, kind text, count integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  select m.folder_node_id, coalesce(m.kind, 'fact'), count(*)::integer
    from memory_access a
    join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
   where a.workspace_id = (select app_workspace_id()) and m.status = any (p_statuses)
     and cardinality(m.access_keys) > 0
     and m.access_keys <@ (select readable_access_keys())
     and m.folder_node_id in (select unnest((select readable_node_ids())))
   group by 1, 2
$$;

-- An admin reads every verdict, so one about a memory in a private place would say that it is there.
-- Judged while it was shared, it loses them when it goes under me/.
create or replace function memories_access_forget() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.folder_node_id is null or exists (
    select 1 from nodes n where n.id = new.folder_node_id and n.visibility::text = 'private'
  ) then
    delete from access_rule_hits h where h.workspace_id = new.workspace_id and h.memory_id = new.id;
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_forget', $ddl$
create trigger memories_access_forget after update of folder_node_id on memories
  for each row when (new.folder_node_id is distinct from old.folder_node_id)
  execute function memories_access_forget()
$ddl$);

-- A memory that comes back into a shared folder after a rule was switched on while it was gone: the
-- rule's job never saw it, so it waits for the check like a new one, with one person. p_since is when
-- it went. Its dedupe key stays, as nothing here can hash: the check writes the right one. Not one a
-- person decided about, or their decision would be lost: restoreMemory sends that one to the check,
-- which asks about the rules that came since.
create or replace function memory_access_again(p_memory uuid, p_since timestamptz, p_person uuid)
  returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_person uuid;
begin
  -- For the rules whose job is not done: it judges what came back since the preview began, however far
  -- from the sentence that is. Without such a rule nobody asks, and a folder may bring back thousands.
  update memories m set shared_at = clock_timestamp()
   where m.id = p_memory
     and exists (select 1 from nodes n where n.workspace_id = m.workspace_id
                    and n.id = m.folder_node_id and n.visibility::text <> 'private')
     and exists (select 1 from access_rules r where r.workspace_id = m.workspace_id
                    and r.state <> 'removed' and r.applied_at is null);
  if not exists (
    select 1 from memories m
      join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
                  and n.visibility::text <> 'private'
      join access_rules r on r.workspace_id = m.workspace_id and r.state = 'active'
                         and r.activated_at > coalesce(p_since, '-infinity')
     where m.id = p_memory
       and not exists (select 1 from memory_access a
                        where a.memory_id = m.id and a.state = 'overruled')) then
    return;
  end if;
  v_person := coalesce(p_person, memory_access_person(p_memory));
  update memories m
     set access_keys = array[coalesce(v_person, '00000000-0000-0000-0000-000000000000')]
   where m.id = p_memory;
  insert into memory_access (memory_id, workspace_id, person_id, state)
  select m.id, m.workspace_id, v_person, 'pending' from memories m where m.id = p_memory
  on conflict (memory_id) do update
    set person_id = excluded.person_id, state = 'pending', rule_ids = '{}'::uuid[], attempts = 0;
end $$;

create or replace function memories_access_back() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform memory_access_again(new.id, least(old.archived_at, old.valid_to), app_acts_as());
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_back', $ddl$
create trigger memories_access_back after update of status on memories
  for each row when (old.status in ('retired', 'archived')
                     and new.status in ('unreviewed', 'accepted'))
  execute function memories_access_back()
$ddl$);

-- A deleted folder that is restored brings its memories back. Each waits with the person it came from.
create or replace function nodes_access_back() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform memory_access_again(m.id, old.deleted_at, null) from memories m
    where m.workspace_id = new.workspace_id and m.folder_node_id = new.id
      and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now());
  return null;
end $$;
select onebrain_deploy.trigger('nodes', 'nodes_access_back', $ddl$
create trigger nodes_access_back after update of deleted_at on nodes
  for each row when (old.deleted_at is not null and new.deleted_at is null
                     and new.kind = 'folder' and new.visibility <> 'private')
  execute function nodes_access_back()
$ddl$);

revoke execute on function access_rules_lock(uuid, integer),
  access_rule_words(text, integer),
  access_rule_progress(uuid, text, double precision, boolean, uuid, boolean),
  access_rule_previewed(uuid, text, boolean), access_rule_applied(uuid), access_rule_preview(uuid),
  access_unsure_seen(uuid[]),
  memories_access_forget(),
  memory_access_again(uuid, timestamptz, uuid), memories_access_back(), nodes_access_back(),
  keyed_memory_counts(text[]) from public;
grant execute on function access_rules_lock(uuid, integer) to onebrain_app, onebrain_loop;
grant execute on function access_rule_words(text, integer),
  access_rule_progress(uuid, text, double precision, boolean, uuid, boolean),
  access_rule_previewed(uuid, text, boolean), access_rule_applied(uuid) to onebrain_loop;
grant execute on function access_rule_preview(uuid), keyed_memory_counts(text[]) to onebrain_app;
