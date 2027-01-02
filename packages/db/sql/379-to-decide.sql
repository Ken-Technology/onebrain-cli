-- DEV-33744: what a person may decide about, for the page "To decide" (listToDecide,
-- packages/domain/src/access-rules/decide.ts). Safe to run again.
--
-- Each function answers for the person who calls and nobody else: for an agent, also their own, it
-- answers nothing. An admin gets no more here than any other person: what they may decide about because
-- they are an admin (may_overrule_access, 375-overrule.sql) came from somebody else, and is not theirs
-- to be asked about.

-- The memories whose key is a person or an agent, oldest first: what the page lists. By person_id,
-- which is whoever's key it is. Without the ruled ones, which are most of the table.
select onebrain_deploy.index($ddl$
create index if not exists memory_access_person_idx on memory_access
  (workspace_id, person_id, created_at, memory_id) where state <> 'ruled'
$ddl$);

-- Whose memories the caller decides about: their own, and those of the team agents whose person they
-- are now (390-agent-person.sql). A deleted agent counts, as in readable_access_keys().
create or replace function access_decides_for() returns uuid[]
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(p.id), '{}'::uuid[])
    from principals me
    join principals p on p.id = me.id
      or (p.workspace_id = app_workspace_id() and p.kind = 'agent' and p.owner_kind = 'workspace'
          and p.person_principal_id = me.id)
   where me.id = app_principal_id() and me.kind = 'user' and app_acts_as() = me.id
$$;

-- The live memories nobody decided about yet, the one that waits the longest first, after p_at and
-- p_id: a page of 20, and one more to say that there is a next page. Each still has the key of whoever
-- it came from, the caller holds every other key on it, and reads its folder.
--
-- It walks the index in its order, looks up one memory after the other and stops at 21, so 300,000
-- that wait cost no more than 30. It stops at 10,000 rows too: whoever looks after an agent may not
-- read the folder it saves in, and 300,000 there took 2 s. Then a last row that is not `listed` says
-- where it stopped, so that the next page goes on from there. That one is hidden from the caller:
-- nothing of it may reach them.
--
-- "offset 0" (378-access-undecided.sql) and the folders as an array keep it a walk. As "in (select ...)"
-- they become a hash join, which has no order: then it reads and sorts everything that waits, 2 s at
-- 150,000.
drop function if exists access_to_decide(timestamptz, uuid);
create or replace function access_to_decide(p_at timestamptz, p_id uuid)
  returns table (memory_id uuid, since timestamptz, listed boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  with walk as materialized (
    select w.* from unnest((select access_decides_for())) as h(holder)
     cross join lateral (
       select a.memory_id, a.created_at, h.holder from memory_access a
        where a.workspace_id = (select app_workspace_id()) and a.person_id = h.holder
          and a.state <> 'ruled'
          and (a.created_at, a.memory_id) > (coalesce(p_at, '-infinity'),
                                             coalesce(p_id, '00000000-0000-0000-0000-000000000000'))
        order by a.created_at, a.memory_id
        limit 10000) w
     order by w.created_at, w.memory_id
     limit 10000
  ), found as materialized (
    select w.memory_id, w.created_at from walk w
     cross join lateral (
       select l.access_keys, l.folder_node_id from memories l
        where l.id = w.memory_id and l.status in ('unreviewed', 'accepted')
          and (l.valid_to is null or l.valid_to > now())
       offset 0) m
     where w.holder = any (m.access_keys)
       and m.access_keys <@ (select readable_access_keys())
       and m.folder_node_id = any ((select readable_node_ids())::uuid[])
     order by w.created_at, w.memory_id
     limit 21
  )
  select f.memory_id, f.created_at, true from found f
  union all
  (select w.memory_id, w.created_at, false from walk w
    where (select count(*) from found) < 21 and (select count(*) from walk) = 10000
    order by w.created_at desc, w.memory_id desc
    limit 1)
$$;

-- What waits leaves the list with its memory: a forgotten, rejected or archived one keeps no row, or
-- the walk above would look at it for good. Back again, it waits again, from then on. Its keys stay on
-- it all the while, so nobody sees more or less for this. One that a person decided about keeps its
-- row, which holds their choice. After memories_access_back (376-access-apply.sql), which goes first by
-- its name and asks about the rules that came since.
create or replace function memories_access_waits() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status not in ('unreviewed', 'accepted') then
    delete from memory_access a where a.memory_id = new.id and a.state in ('pending', 'unsure');
  elsif exists (select 1 from memories m cross join unnest(m.access_keys) as k
                 where m.id = new.id
                   and not exists (select 1 from access_rules r
                                    where r.workspace_id = new.workspace_id and r.id = k)) then
    insert into memory_access (memory_id, workspace_id, person_id, state)
    select m.id, m.workspace_id,
           coalesce((select k from unnest(m.access_keys) as k
                      where k <> '00000000-0000-0000-0000-000000000000'
                        and not exists (select 1 from access_rules r
                                         where r.workspace_id = m.workspace_id and r.id = k)
                      limit 1),
                    memory_came_from(m.workspace_id, m.source_item_id, m.on_behalf_of,
                                     m.author_principal_id)),
           'pending'
      from memories m where m.id = new.id
    on conflict (memory_id) do nothing;
  end if;
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_waits', $ddl$
create trigger memories_access_waits after update of status on memories
  for each row when (cardinality(old.access_keys) > 0
                     and (old.status in ('unreviewed', 'accepted'))
                         is distinct from (new.status in ('unreviewed', 'accepted')))
  execute function memories_access_waits()
$ddl$);

-- Of these memories, the first 20 live ones, in their order, that came from the caller or from a team
-- agent of theirs: that agent's name, or null when it is their own, and who sees it now, as
-- memory_access_shown says it. It asks may_overrule_access, so the page never shows one whose choice
-- would be refused. That costs some milliseconds each, and a search brings 500 that are mostly somebody
-- else's: so it is asked last, and "offset 0" keeps it last. "rows 20", as it answers no more: without it
-- a plan counts on 1,000, and in a small team reads every memory to join them to these.
create or replace function access_decidable(p_memories uuid[])
  returns table (memory_id uuid, agent text, state text, rule_ids uuid[])
  language sql stable security definer rows 20 set search_path = public, pg_temp as $$
  select w.id, (select p.display_name from principals p where p.id = w.person and p.kind = 'agent'),
         s.state, s.rule_ids
    from unnest(p_memories) with ordinality as i(id, n)
   cross join lateral (
     select m.id, memory_access_person(m.id) as person from memories m
      where m.id = i.id and m.workspace_id = app_workspace_id()
        and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
     offset 0) w
   cross join lateral memory_access_shown(w.id) s
   where w.person = any ((select access_decides_for())::uuid[])
   order by i.n
   limit 20
$$;

-- The active rules the caller passes, and whom each lets in: whether it names the caller, the others
-- it names, and its groups. `who` stands for all of them, the people of each group too: two people can
-- have one name, so names never say whether two rules let in the same. No sentence: that is for admins
-- alone (370-memory-only-tables.sql). A rule they do not pass is left out, for an admin too, so nothing
-- says that it is there.
drop function if exists access_rules_passed();
create or replace function access_rules_passed()
  returns table (id uuid, me boolean, people jsonb, groups jsonb, who text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select r.id, app_principal_id() = any (r.principal_ids),
         coalesce((select jsonb_agg(jsonb_build_object('name', p.display_name, 'email', p.email)
                                    order by p.display_name, p.id)
                     from workspace_members m join principals p on p.id = m.principal_id
                    where m.workspace_id = r.workspace_id and p.id = any (r.principal_ids)
                      and p.id <> app_principal_id()), '[]'::jsonb),
         coalesce((select jsonb_agg(jsonb_build_object('name', g.name, 'size', (
                            select count(*) from group_members gm
                             where gm.workspace_id = g.workspace_id and gm.group_id = g.id))
                          order by g.name, g.id)
                     from groups g where g.workspace_id = r.workspace_id and g.id = any (r.group_ids)),
                  '[]'::jsonb),
         encode(sha256(convert_to(jsonb_build_array(
           array(select m.principal_id from workspace_members m
                  where m.workspace_id = r.workspace_id and m.principal_id = any (r.principal_ids)
                  order by m.principal_id),
           array(select jsonb_build_array(g.id, array(
                          select gm.principal_id from group_members gm
                           where gm.workspace_id = g.workspace_id and gm.group_id = g.id
                           order by gm.principal_id))
                   from groups g
                  where g.workspace_id = r.workspace_id and g.id = any (r.group_ids)
                  order by g.id))::text, 'UTF8')), 'hex')
    from access_rules r
   where r.workspace_id = app_workspace_id() and r.state = 'active'
     and r.id = any (readable_access_keys()) and cardinality(access_decides_for()) > 0
   order by r.created_at, r.id
$$;

-- The team agents nobody looks after, of which a memory is waiting that so nobody sees, by name: for
-- getStatus, which asks often. An admin alone, as agents_stuck (377-agent-person-keys.sql), which
-- counts them. 436-agents-unseen-walk.sql replaces it with one that stops at the first one of each
-- agent: this one reads every memory that waits in the workspace.
create or replace function agents_unseen() returns setof text
  language sql stable security definer set search_path = public, pg_temp as $$
  select p.display_name from principals p
   where p.workspace_id = app_workspace_id() and p.kind = 'agent' and p.owner_kind = 'workspace'
     and p.person_principal_id is null and access_rules_admin()
     and exists (
       select 1 from memory_access a
        cross join lateral (
          select l.access_keys from memories l
           where l.id = a.memory_id and l.status in ('unreviewed', 'accepted')
             and (l.valid_to is null or l.valid_to > now())
          offset 0) m
        where a.workspace_id = p.workspace_id and a.person_id = p.id and a.state <> 'ruled'
          and p.id = any (m.access_keys))
   order by p.display_name
$$;

revoke execute on function access_decides_for(), access_to_decide(timestamptz, uuid),
  memories_access_waits(), access_decidable(uuid[]), access_rules_passed(), agents_unseen()
  from public;
grant execute on function access_to_decide(timestamptz, uuid), access_decidable(uuid[]),
  access_rules_passed(), agents_unseen() to onebrain_app;
