-- DEV-32609: memories.access_keys decides who sees a memory, on top of the folder rule. What each
-- value means is on the column in schema.ts; the rules' own policies are in
-- 370-memory-only-tables.sql. Safe to run again.
--
-- Never roll back past this file once a rule is active: an older image's migrate puts back the
-- policies that know no keys, and every hidden memory shows.
--
-- A caller sees a memory when access_keys is null or empty, or when they hold every key in it. A key
-- is a person's id or a rule's id. Nothing about a rule's people is copied to a memory, so a change
-- of a rule or of a group counts from the next statement, with no memory rewritten.
--
-- Fail closed: while the workspace has an active rule, a memory that lands in a shared folder with no
-- decision gets the key of the person it came from, or the nil uuid, which nobody holds. An unsure
-- one stays with that person (memory_came_from, below).

-- The keys the caller holds: their own id, every active rule that admits them (by name or through a
-- group they are in now), and every removed rule, which hides nothing any more. A draft rule is
-- never a key, not even for the people it names. A definer: a member may not read the rules.
-- 377-agent-person-keys.sql replaces it, with the team agents whose person the caller is.
create or replace function readable_access_keys() returns uuid[]
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(k), '{}'::uuid[]) from (
    select app_acts_as() as k where app_acts_as() is not null
    union
    select r.id from access_rules r
     where r.workspace_id = app_workspace_id()
       and (r.state = 'removed'
            or r.state = 'active'
               and (app_acts_as() = any (r.principal_ids)
                    or exists (select 1 from group_members g
                                where g.workspace_id = r.workspace_id
                                  and g.group_id = any (r.group_ids)
                                  and g.principal_id = app_acts_as())))
  ) held
$$;

-- Whether the workspace has an active rule: without one no memory gets a key.
create or replace function access_rules_active() returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from access_rules r
                  where r.workspace_id = app_workspace_id() and r.state = 'active')
$$;

revoke execute on function readable_access_keys(), access_rules_active() from public;
grant execute on function readable_access_keys() to onebrain_app;
grant execute on function access_rules_active() to onebrain_app, onebrain_loop;

-- A memory's chunks carry a copy of its keys. Asking the policy on memories for each chunk instead
-- (300-evidence-targets-probe.sql) hashes the caller's readable set once more and probes a memory for
-- each chunk the vector walk meets: the search statement took 14 to 32% longer at 200,000 memories.
-- The column is in schema.ts (migration 0038), so its lock on chunks ends with the Drizzle step, not
-- with this folder's transaction. No row needs filling: no memory had a key before this file.

-- memories_app and chunks_app as 32-access-fast.sql states them, the readable nodes asked for as
-- 102-readable-once.sql says, each with one more condition in using. (select readable_access_keys())
-- runs once per statement, and only when a row has keys. An array with a null in it is contained in no
-- array, so such a row would show to nobody: the triggers below refuse one. The with check stays as it
-- was: the triggers decide the keys, not the caller.
--
-- "case ... end <> 1" says no more than the condition inside it. It is there for the planner, which
-- must expect these to keep nearly every row, as they do. Bare, it asks the column's statistics, and a
-- column that was just added has none until the next analyze: "is null" then counts as one row in 200,
-- and the vector search left its index, 8 s instead of 30 ms at 200,000 memories. As a true or false
-- case it counts as one row in two, and the first page of GET memories sorted a workspace of 30,000.
-- As "not this one value" it counts as 199 in 200, with statistics and without.
select onebrain_deploy.policy('memories', 'memories_app', $ddl$
create policy memories_app on memories for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (case when (select readable_node_ids())[width_bucket(folder_node_id, (select readable_node_ids()))] = folder_node_id
              then true else false end
         or (folder_node_id is null and owner_principal_id = app_acts_as()))
    and case when access_keys is null or access_keys <@ (select readable_access_keys())
             then 0 else 1 end <> 1)
  with check (
    workspace_id = (select app_workspace_id())
    and (case when folder_node_id is null then owner_principal_id = app_acts_as()
              else can_write(folder_node_id) end))
$ddl$);
select onebrain_deploy.policy('chunks', 'chunks_app', $ddl$
create policy chunks_app on chunks for select to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id
              then true else false end
         or (node_id is null and owner_principal_id = app_acts_as()))
    and case when access_keys is null or access_keys <@ (select readable_access_keys())
             then 0 else 1 end <> 1)
$ddl$);

-- A chunk's keys are its memory's, whatever the writer sent, and null when the memory has none, so a
-- memory checked and found free rewrites no chunk. A definer: the writing role's policies must not
-- decide which keys it finds.
create or replace function chunks_access_keys() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  new.access_keys := case when new.owner_kind = 'memory' then
    (select nullif(m.access_keys, '{}'::uuid[]) from memories m where m.id = new.owner_id) end;
  return new;
end $$;
select onebrain_deploy.trigger('chunks', 'chunks_access_keys', $ddl$
create trigger chunks_access_keys
  before insert or update of owner_kind, owner_id, access_keys on chunks
  for each row execute function chunks_access_keys()
$ddl$);

-- A change of a memory's keys goes to its chunks in the same transaction. First the advisory lock the
-- chunk job writes a memory's chunks under (writeChunks, packages/domain/src/chunks/index-owner.ts):
-- a job that runs now commits before the update below, which then finds its rows, and one that comes
-- later reads the new keys. The memory's row is locked before it, as in a move (346-memory-move.sql).
create or replace function memories_access_chunks() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.id::text, 0));
  update chunks c set access_keys = new.access_keys
   where c.owner_kind = 'memory' and c.owner_id = new.id
     and c.access_keys is distinct from nullif(new.access_keys, '{}'::uuid[]);
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_chunks', $ddl$
create trigger memories_access_chunks after update on memories
  for each row when (new.access_keys is distinct from old.access_keys)
  execute function memories_access_chunks()
$ddl$);

-- Whom a memory came from, from its own columns: whom its source was captured for, else the owner of
-- a private source, else who wrote it, or the person an agent wrote it for. A save from before
-- DEV-20542 has a source that names nobody, and a source can be gone. Never by the writer when that
-- is the loop's own agent: it writes for everybody, and names the owner of the private place it
-- wrote in, not whom the words came from. Nor when the writer is no member and no agent of the
-- workspace: neither column has a foreign key, and a rule's id there would become a key that opens
-- an unsure memory to everyone the rule admits. Null when nobody is known.
create or replace function memory_came_from(p_workspace uuid, p_source uuid, p_on_behalf_of uuid,
                                            p_author uuid) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select coalesce(s.captured_by, s.owner_principal_id) from source_items s
      where s.workspace_id = p_workspace and s.id = p_source),
    (select w.id from (select coalesce(p_on_behalf_of, p_author) as id) w
      where not exists (select 1 from loop_settings l
                         where l.workspace_id = p_workspace and l.agent_id = p_author)
        and (exists (select 1 from workspace_members m
                      where m.workspace_id = p_workspace and m.principal_id = w.id)
             or exists (select 1 from principals p
                         where p.id = w.id and p.kind = 'agent' and p.workspace_id = p_workspace))))
$$;

-- The keys a new memory starts with. Not a definer, or current_user would always be the owner
-- (30-access.sql). "Shared" is a folder that is not under me/: the caller's private place needs no
-- key, its owner alone reads it. A folder the role cannot see counts as shared.
--   onebrain_app   what it sent is ignored: the person it acts for, or null
--   onebrain_loop  its decision when it is one (no rule, active rules, or the person the source came
--                  from), that person when it sent none, an error for anything else. And an error,
--                  wherever the memory goes, when its author is not the loop's own agent: a memory
--                  with no source came from its author, who alone sees it when the model is unsure
create or replace function memories_access_insert() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  v_sent uuid[] := new.access_keys;
  v_waits uuid[];
begin
  if current_user not in ('onebrain_app', 'onebrain_loop') then
    if array_position(v_sent, null) is not null then
      raise exception 'an access key is never null' using errcode = '42501';
    end if;
    return new;
  end if;
  if current_user = 'onebrain_loop' and new.author_principal_id is distinct from loop_agent_id() then
    raise exception 'the loop writes a memory as its own agent' using errcode = '42501';
  end if;

  new.access_keys := null;
  if new.folder_node_id is null then
    return new;
  end if;
  -- The rules stay as read here until this transaction ends (holdRules,
  -- packages/domain/src/access-rules/lock.ts). The writers took it before their other locks; here it
  -- is for one that forgot.
  perform pg_advisory_xact_lock_shared(
    hashtextextended('access-rules:' || new.workspace_id::text, 0));
  if not access_rules_active() then
    return new;
  end if;
  if exists (select 1 from nodes n
              where n.id = new.folder_node_id and n.visibility::text = 'private') then
    return new;
  end if;

  if current_user = 'onebrain_app' then
    new.access_keys := array[coalesce(app_acts_as(), '00000000-0000-0000-0000-000000000000')];
    return new;
  end if;

  -- A private source names no captured_by: its owner is who it came from.
  v_waits := array[coalesce(
    (select coalesce(s.captured_by, s.owner_principal_id) from source_items s
      where s.workspace_id = new.workspace_id and s.id = new.source_item_id),
    '00000000-0000-0000-0000-000000000000')];
  if v_sent is null then
    new.access_keys := v_waits;
  elsif array_ndims(v_sent) > 1 then
    raise exception 'the keys of a memory are one flat list' using errcode = '42501';
  elsif v_sent = v_waits or not exists (
    select 1 from unnest(v_sent) as k
     where not exists (select 1 from access_rules r
                        where r.workspace_id = new.workspace_id and r.id = k and r.state = 'active')
  ) then
    new.access_keys := v_sent;
  else
    raise exception 'not the keys of a decision' using errcode = '42501';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_insert', $ddl$
create trigger memories_access_insert before insert on memories
  for each row execute function memories_access_insert()
$ddl$);

-- No role a request or a job logs in as changes the keys: set_memory_access below runs as the owner.
create or replace function memories_access_keep() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.access_keys is distinct from old.access_keys
     and (current_user in ('onebrain_app', 'onebrain_loop')
          or array_position(new.access_keys, null) is not null) then
    raise exception 'only set_memory_access changes who may see a memory' using errcode = '42501';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_keep', $ddl$
create trigger memories_access_keep before update of access_keys on memories
  for each row execute function memories_access_keep()
$ddl$);

-- A move between a private place and a shared one: shared waits for the check like a new memory,
-- private needs no key. Between two shared folders the keys stay. A definer, so it holds whoever
-- moves the row; it reads the row's own workspace, as a statement by hand sets none. Its name sorts
-- after memories_access_keep, which so sees only what the statement itself set.
create or replace function memories_access_place() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.folder_node_id is null or exists (
    select 1 from nodes n where n.id = new.folder_node_id and n.visibility::text = 'private'
  ) then
    new.access_keys := null;
  elsif old.folder_node_id is null or exists (
    select 1 from nodes n where n.id = old.folder_node_id and n.visibility::text = 'private'
  ) then
    -- For the rules that are still a draft: their job judges what came since the preview began.
    new.shared_at := clock_timestamp();
    if exists (select 1 from access_rules r
                where r.workspace_id = new.workspace_id and r.state = 'active') then
      new.access_keys := array[coalesce(app_acts_as(), '00000000-0000-0000-0000-000000000000')];
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_place', $ddl$
create trigger memories_access_place before update of folder_node_id on memories
  for each row execute function memories_access_place()
$ddl$);

-- The memory_access row of a memory that has keys, which is what the check works from: pending for a
-- person's key, else ruled. person_id is that person, else whom the memory came from, so that an
-- unsure check later finds them whatever became of the source. After a move the old row goes first:
-- it was about the other place.
create or replace function memories_access_note() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ruled boolean;
begin
  if tg_op = 'UPDATE' then
    delete from memory_access a where a.memory_id = new.id;
  end if;
  if cardinality(new.access_keys) > 0 then
    v_ruled := exists (select 1 from access_rules r
                        where r.workspace_id = new.workspace_id and r.id = any (new.access_keys));
    insert into memory_access (memory_id, workspace_id, person_id, state, rule_ids)
    values (new.id, new.workspace_id,
            coalesce(
              case when not v_ruled
                   then nullif(new.access_keys[1], '00000000-0000-0000-0000-000000000000') end,
              memory_came_from(new.workspace_id, new.source_item_id, new.on_behalf_of,
                               new.author_principal_id)),
            case when v_ruled then 'ruled' else 'pending' end,
            case when v_ruled then new.access_keys else '{}'::uuid[] end);
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_noted', $ddl$
create trigger memories_access_noted after insert on memories
  for each row when (cardinality(new.access_keys) > 0) execute function memories_access_note()
$ddl$);
select onebrain_deploy.trigger('memories', 'memories_access_moved', $ddl$
create trigger memories_access_moved after update of folder_node_id on memories
  for each row when (new.access_keys is distinct from old.access_keys)
  execute function memories_access_note()
$ddl$);

-- Whom a stored memory came from, for the check and for set_memory_access: whoever's key it has now,
-- else whom its memory_access row names, else memory_came_from. The row is safe to trust: only these
-- functions write its person_id (370-memory-only-tables.sql). Null when nobody is known, and for a
-- memory of another workspace.
create or replace function memory_access_person(p_memory uuid) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select nullif(k, '00000000-0000-0000-0000-000000000000') from unnest(m.access_keys) as k
      where not exists (select 1 from access_rules r where r.id = k) limit 1),
    (select a.person_id from memory_access a where a.memory_id = m.id),
    memory_came_from(m.workspace_id, m.source_item_id, m.on_behalf_of, m.author_principal_id))
    from memories m where m.id = p_memory and m.workspace_id = app_workspace_id()
$$;

-- Takes the verifier's verdict back once somebody may see a memory who could not before: p_old are the
-- keys it had, and its row has the new ones. The verdict came of texts that all its readers could see
-- then (verify/memory.ts), and would tell a new one of a text hidden from them. The memory waits, and
-- the verifier looks again (DEV-32614). For whatever changes the keys of a stored memory:
-- set_memory_access below, and overrule_memory_access (375-overrule.sql).
--
-- With an old key gone, people who do not hold it may see the memory now. One of tier 1 to 3 gets no
-- check, so it waits for none (223-stier-trust-tiers.sql). At the cap (capped) nothing was read.
create or replace function memory_access_widened(p_memory uuid, p_old uuid[]) returns void
  language sql volatile security definer set search_path = public, pg_temp as $$
  update memories m
     set verify_state = case when m.source_tier between 1 and 3 then null else 'waiting' end,
         verifier_confidence = null, verified_at = null
   where m.id = p_memory and m.verify_state in ('supported', 'unsupported', 'no_evidence')
     and not coalesce(p_old, '{}'::uuid[]) <@ coalesce(m.access_keys, '{}'::uuid[])
$$;

-- The one way a job changes the keys of a stored memory: the loop's decision about it. True when it
-- wrote.
--   ruled   p_rules are the rules that cover it, all active. None: no rule does, and no row stays.
--   unsure  the model could not tell: only the person it came from (memory_access_person) sees it,
--           until a person decides. Nobody, when nobody is known.
-- An overruled memory: a person decided about it, among the rules in overruled_rules, which were the
-- active ones then. No answer about one of those changes anything, and the row stays overruled. The
-- rules whose keys it has stay whatever the answer, so it never opens to more than the person chose:
--   ruled   the later rules in p_rules are added to them. The key of a person goes: it only stood
--           for the answer that is here now.
--   unsure  the key of the person it came from is added to them. But with no later rule active,
--           there is nothing to be unsure about.
-- What changes no key writes nothing, so it stays as the person left it. A caller leaves
-- overruled_rules out of what it asks the model, or doubt about one of them would close the memory.
-- A memory in a private place has no keys. p_dedupe_key is the memory's key under its new readers
-- (memoryScope, packages/domain/src/memories/keys.ts), so the same words for other readers are
-- another memory. For an overruled one those are the rules it has with what is added, not p_rules.
create or replace function set_memory_access(p_memory uuid, p_state text, p_rules uuid[],
                                             p_dedupe_key text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_memory record;
  v_row memory_access%rowtype;
  v_rules uuid[] := case when p_state = 'ruled' then p_rules else '{}'::uuid[] end;
  v_person uuid;
  v_keys uuid[];
begin
  if p_state is null or p_state not in ('ruled', 'unsure') or p_rules is null
     or array_ndims(p_rules) > 1 then
    raise exception 'a decision is ruled or unsure, with one flat list of rules'
      using errcode = '22023';
  end if;
  select m.folder_node_id, m.access_keys into v_memory
    from memories m where m.id = p_memory and m.workspace_id = v_ws
     for update;
  if not found then
    raise exception 'no such memory in this workspace' using errcode = '42501';
  end if;
  if exists (select 1 from unnest(p_rules) as k
              where not exists (select 1 from access_rules r
                                 where r.workspace_id = v_ws and r.id = k and r.state = 'active')) then
    raise exception 'not an active rule of this workspace' using errcode = '42501';
  end if;
  select a.* into v_row from memory_access a where a.memory_id = p_memory for update;
  if v_memory.folder_node_id is null or exists (
    select 1 from nodes n where n.id = v_memory.folder_node_id and n.visibility::text = 'private'
  ) then
    return false;
  end if;

  v_person := memory_access_person(p_memory);
  if v_row.state = 'overruled' then
    v_rules := array(select k from unnest(v_memory.access_keys) as k
                      where exists (select 1 from access_rules r
                                     where r.workspace_id = v_ws and r.id = k));
    if p_state = 'ruled' then
      v_rules := v_rules || array(select distinct k from unnest(p_rules) as k
                                   where k <> all (v_row.overruled_rules) and k <> all (v_rules));
      v_keys := v_rules;
    elsif exists (select 1 from access_rules r
                   where r.workspace_id = v_ws and r.state = 'active'
                     and r.id <> all (v_row.overruled_rules)) then
      v_keys := v_rules || coalesce(v_person, '00000000-0000-0000-0000-000000000000');
    else
      return false;
    end if;
    if v_keys = coalesce(v_memory.access_keys, '{}'::uuid[]) then
      return false;
    end if;
  else
    v_keys := case when p_state = 'ruled' then v_rules
                   else array[coalesce(v_person, '00000000-0000-0000-0000-000000000000')] end;
  end if;

  update memories m set access_keys = v_keys, dedupe_key = p_dedupe_key where m.id = p_memory;
  perform memory_access_widened(p_memory, v_memory.access_keys);

  if v_row.state = 'overruled' then
    -- The rules it has now, and the ones the person took it out of: they say what was decided about.
    update memory_access a
       set person_id = v_person,
           rule_ids = array(select k from unnest(a.rule_ids) as k
                             where k = any (a.overruled_rules) and k <> all (v_rules)) || v_rules
     where a.memory_id = p_memory;
  elsif cardinality(v_keys) = 0 then
    delete from memory_access a where a.memory_id = p_memory;
  else
    insert into memory_access (memory_id, workspace_id, person_id, state, rule_ids)
    values (p_memory, v_ws, v_person, p_state, v_rules)
    on conflict (memory_id) do update
      set person_id = excluded.person_id, state = excluded.state, rule_ids = excluded.rule_ids;
  end if;
  return true;
end $$;

-- How many memories each rule of the workspace covers now (AccessRule.covered,
-- packages/domain/src/access-rules/types.ts): one row a rule for an admin, none for anyone else. A
-- definer, because a memory_access row shows only with its memory: an admin the rule does not admit
-- would count 0. A number is all it tells them. A rule covers the memories that hold its key,
-- whoever decided so. Not rule_ids: it can still name a rule a person took the memory out of. A
-- removed rule hides nothing any more, so it covers nothing. Only a live memory counts: a retired,
-- rejected or archived one keeps its row, and nobody finds it whatever the rule says.
--
-- The rows that name the rule hold every memory with its key, and few others, so they are what is
-- counted (369-counts.sql): exact below exact_below(), from there on an estimate. As a plain join it
-- read all of memories at each opening of the page.
create or replace function access_rules_covered() returns table (rule_id uuid, covered integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  with named as materialized (
    select r.id as rule_id, a.memory_id,
           row_number() over (partition by r.id order by a.memory_id) as nth,
           count(*) over (partition by r.id) as total
      from access_rules r
      join memory_access a on a.workspace_id = r.workspace_id and a.state in ('ruled', 'overruled')
                          and r.id = any (a.rule_ids)
     where r.workspace_id = app_workspace_id() and r.state = 'active' and access_rules_admin()
  )
  select r.id, c.n
    from access_rules r
   cross join lateral (
     select counted(count(*), max(live.nth), max(live.total)) as n
       from (select n.nth, n.total
               from named n
              cross join lateral (
                select 1 from memories m
                 where m.id = n.memory_id and r.id = any (m.access_keys)
                   and m.status in ('unreviewed', 'accepted')
                   and (m.valid_to is null or m.valid_to > now())
                offset 0) m
              where n.rule_id = r.id
              limit exact_below()) live) c
   where r.workspace_id = app_workspace_id() and access_rules_admin()
$$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function chunks_access_keys(), memories_access_chunks(),
  memories_access_insert(), memories_access_keep(), memories_access_place(), memories_access_note(),
  memory_came_from(uuid, uuid, uuid, uuid), memory_access_person(uuid),
  memory_access_widened(uuid, uuid[]), set_memory_access(uuid, text, uuid[], text),
  access_rules_covered() from public;
grant execute on function memory_access_person(uuid), set_memory_access(uuid, text, uuid[], text)
  to onebrain_loop;
grant execute on function access_rules_covered() to onebrain_app;
