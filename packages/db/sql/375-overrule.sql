-- DEV-32618: a person decides who may see one memory, instead of the model. The loop's twin is
-- set_memory_access (371-access-keys.sql), which leaves alone what is decided here. Safe to run again.
--
-- Opening a memory shows it to more people, so every function here goes by the database alone, never
-- by what the API says of its caller. Moving the memory into me/ and back to a shared folder loses
-- the decision (memories_access_note, 371): sharing it again is a new choice, and it waits for the
-- check.

-- Whether the caller may overrule the model on a memory: a person, never an agent, not even their
-- own; who sees the memory now, by its folder and its keys; and whom it came from, or an admin. What
-- a team agent saved is up to the person an admin gave that agent (390-agent-person.sql), for as long
-- as they are its person, also once the agent is deleted. Not in a private place, where no rule holds.
-- The one rule for the functions below, and for the API.
create or replace function may_overrule_access(p_memory uuid) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from memories m
      join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
      join principals p on p.id = app_principal_id() and p.kind = 'user'
     where m.id = p_memory and m.workspace_id = app_workspace_id()
       and n.visibility::text <> 'private'
       and app_acts_as() = p.id
       and node_access(n.id) is not null
       and (m.access_keys is null or m.access_keys <@ readable_access_keys())
       and (access_rules_admin() or memory_access_person(m.id) = p.id
            or exists (select 1 from principals a
                        where a.id = memory_access_person(m.id) and a.workspace_id = m.workspace_id
                          and a.kind = 'agent' and a.owner_kind = 'workspace'
                          and a.person_principal_id = p.id)))
$$;

-- Whether the caller may put a memory under these rules: each is an active rule of this workspace, and
-- one they pass, unless they are an admin. One false for all of it, so nobody learns that a rule is
-- there. The API asks before it looks for a memory with the same words: that answer comes second.
create or replace function may_choose_rules(p_rules uuid[]) returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from unnest(p_rules) as k
                      where not exists (select 1 from access_rules r
                                         where r.workspace_id = app_workspace_id() and r.id = k
                                           and r.state = 'active'))
     and (access_rules_admin() or p_rules <@ readable_access_keys())
$$;

-- What GET memories/{id} says of a memory's access to who may overrule it: one row, and none for
-- anyone else, so the API leaves the field out. By the keys, not by the row's rule_ids, which can name
-- a rule the memory was taken out of. A removed rule hides nothing, so it is not named, and a memory
-- only such rules covered is open. With the key of a person it is pending, whatever the row says: it
-- shows to that one person until it is checked or somebody decides. An overruled memory gets one too,
-- when the model is unsure about a rule that came later (set_memory_access).
create or replace function memory_access_shown(p_memory uuid)
  returns table (state text, rule_ids uuid[])
  language sql stable security definer set search_path = public, pg_temp as $$
  select case when exists (select 1 from unnest(m.access_keys) as k
                            where not exists (select 1 from access_rules r
                                               where r.workspace_id = m.workspace_id and r.id = k))
                then 'pending'
              when a.state = 'overruled' then 'overruled'
              when cardinality(c.rules) > 0 then 'ruled'
              else 'open' end,
         c.rules
    from memories m
    left join memory_access a on a.memory_id = m.id
    cross join lateral (
      select array(select r.id from access_rules r
                    where r.workspace_id = m.workspace_id and r.state = 'active'
                      and r.id = any (m.access_keys)
                    order by r.created_at, r.id) as rules) c
   where m.id = p_memory and may_overrule_access(p_memory)
$$;

-- Puts a memory under exactly the rules in p_rules; none opens it to everyone who reads its folder.
-- The key of a person goes with the old ones: it stood for an answer that is here now. The row says
-- overruled, and overruled_rules holds every rule that is active now, chosen or not, so no later
-- answer about one of them changes anything. A rule that comes later is still judged for it, with all
-- its tries (attempts).
--
-- Refused, with nothing written:
--   OB404  the caller may not (may_overrule_access). The API answers as for an unknown id
--   OB400  a rule the caller may not choose (may_choose_rules): whom the memory came from would lose
--          sight of it by mistake. A team agent can: its person decides by the rules they pass
--
-- p_dedupe_key is the memory's key under its new readers (memoryScope,
-- packages/domain/src/memories/keys.ts), and the caller holds its lock, as every writer of one does.
-- Another live memory can hold it. When the caller sees that one, the API answered conflict before
-- it came here. When they do not (an admin chose a rule they do not pass), nothing may tell them, so
-- both stay, and this one's key gets its id behind it: a later save joins the other, and the dream
-- pass merges the two as it merges any twins.
create or replace function overrule_memory_access(p_memory uuid, p_rules uuid[], p_dedupe_key text)
  returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_old uuid[];
  v_live boolean;
  v_person uuid;
  v_rules uuid[];
  v_key text := p_dedupe_key;
begin
  if p_rules is null or array_ndims(p_rules) > 1 or array_position(p_rules, null) is not null
     or p_dedupe_key is null then
    raise exception 'one flat list of rules, and a dedupe key' using errcode = '22023';
  end if;
  -- Locked first, so that what is checked is what is changed.
  select m.access_keys, m.valid_to is null and m.status <> 'archived'
    into v_old, v_live
    from memories m where m.id = p_memory and m.workspace_id = v_ws for update;
  -- So is the agent it came from, when the caller decides as that agent's person: an admin who takes
  -- them off, or their leaving the team, waits for this decision, or this waits and is refused.
  perform 1 from principals a
    where a.id = memory_access_person(p_memory) and a.person_principal_id = app_principal_id()
      for share;
  if v_live is null or not may_overrule_access(p_memory) then
    raise exception 'no such memory' using errcode = 'OB404';
  end if;
  v_rules := array(select distinct k from unnest(p_rules) as k);
  if not may_choose_rules(v_rules) then
    raise exception 'not a rule the caller may choose' using errcode = 'OB400';
  end if;

  if v_live and exists (
    select 1 from memories m
     where m.workspace_id = v_ws and m.dedupe_key = p_dedupe_key and m.id <> p_memory
       and m.valid_to is null and m.status <> 'archived'
       and not (m.access_keys is null or m.access_keys <@ readable_access_keys())
  ) then
    v_key := p_dedupe_key || ' ' || p_memory;
  end if;

  v_person := memory_access_person(p_memory); -- before its key goes
  update memories m set access_keys = v_rules, dedupe_key = v_key where m.id = p_memory;
  perform memory_access_widened(p_memory, v_old);
  insert into memory_access (memory_id, workspace_id, person_id, state, rule_ids, overruled_rules,
                             decided_by, decided_at)
  values (p_memory, v_ws, v_person, 'overruled', v_rules,
          array(select r.id from access_rules r where r.workspace_id = v_ws and r.state = 'active'),
          app_principal_id(), now())
  on conflict (memory_id) do update
    set person_id = excluded.person_id, state = excluded.state, rule_ids = excluded.rule_ids,
        overruled_rules = excluded.overruled_rules, decided_by = excluded.decided_by,
        decided_at = excluded.decided_at, attempts = 0;
end $$;

-- The live memories beside p_memory that more people read than p_rules admits, but not one a person
-- decided about, nor one that is back with its own person. Which of them say the same words, only their
-- dedupe keys tell. None for a caller who may not put p_memory under p_rules.
create or replace function memory_copies(p_memory uuid, p_rules uuid[])
  returns table (id uuid, keys uuid[], words text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select c.id, coalesce(c.access_keys, '{}'::uuid[]), split_part(c.dedupe_key, ' ', 1)
    from memories m
    join memories c on c.workspace_id = m.workspace_id and c.folder_node_id = m.folder_node_id
   where m.id = p_memory and may_overrule_access(m.id) and may_choose_rules(p_rules)
     and m.status in ('unreviewed', 'accepted') and m.valid_to is null and c.id <> m.id
     and c.status in ('unreviewed', 'accepted') and c.valid_to is null
     and not p_rules <@ coalesce(c.access_keys, '{}'::uuid[])
     and not exists (select 1 from memory_access a where a.memory_id = c.id and a.state = 'overruled')
     and not exists (select 1 from unnest(c.access_keys) as k
                      where k not in (select r.id from access_rules r))
$$;

-- The keys they have: a dedupe key is hashed with them, and only the API can hash.
create or replace function memory_copy_keys(p_memory uuid, p_rules uuid[]) returns setof uuid[]
  language sql stable security definer set search_path = public, pg_temp as $$
  select distinct c.keys from memory_copies(p_memory, p_rules) c
$$;

-- Takes those whose dedupe key is in p_keys back to whom each came from, to wait for its check, and
-- answers their ids, for the queue alone. Before overrule_memory_access, under the lock of the words'
-- key with no access keys (chosen.ts). The rows are locked in id order with p_memory, as the loop
-- does. A copy's dedupe key gets its id behind it until the check writes the real one.
create or replace function memory_copies_wait(p_memory uuid, p_rules uuid[], p_keys text[])
  returns setof uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_copy record;
begin
  perform 1 from memories m
    where m.workspace_id = app_workspace_id() and m.id = any (p_memory || array(
      select c.id from memory_copies(p_memory, p_rules) c where c.words = any (p_keys)))
    order by m.id for update;
  for v_copy in select c.*, memory_access_person(c.id) as person
                  from memory_copies(p_memory, p_rules) c where c.words = any (p_keys) loop
    update memories m set dedupe_key = v_copy.words || ' ' || m.id,
           access_keys = array[coalesce(v_copy.person, '00000000-0000-0000-0000-000000000000')]
     where m.id = v_copy.id;
    perform memory_access_widened(v_copy.id, v_copy.keys);
    insert into memory_access (memory_id, workspace_id, person_id, state)
    values (v_copy.id, app_workspace_id(), v_copy.person, 'pending')
    on conflict (memory_id) do update
      set person_id = excluded.person_id, state = excluded.state, rule_ids = '{}', attempts = 0;
    return next v_copy.id;
  end loop;
end $$;

revoke execute on function may_overrule_access(uuid), may_choose_rules(uuid[]),
  memory_access_shown(uuid), overrule_memory_access(uuid, uuid[], text), memory_copies(uuid, uuid[]),
  memory_copy_keys(uuid, uuid[]), memory_copies_wait(uuid, uuid[], text[]) from public;
grant execute on function may_overrule_access(uuid), may_choose_rules(uuid[]),
  memory_access_shown(uuid), overrule_memory_access(uuid, uuid[], text),
  memory_copy_keys(uuid, uuid[]), memory_copies_wait(uuid, uuid[], text[]) to onebrain_app;
