-- DEV-32676: a team agent's person (principals.person_principal_id, 390-agent-person.sql) sees what
-- waits for its check or was left unsure and came from that agent. They decide about what came from it
-- too (may_overrule_access, 375-overrule.sql). Safe to run again.
--
-- Such a memory has the agent's own id as its key, so nobody but the agent saw it. The agent's id
-- stays the key, and here its person holds that key too. So nothing on a memory changes when an
-- admin gives the agent a person, takes them back or the person leaves: the next statement follows.
-- That is also why memory_came_from (371-access-keys.sql) names the agent and not its person: what
-- it answers is written on the memory, and a person's own key would stay theirs for good.
--
-- The agent gains nothing: it acts as itself, and nobody's person is an agent (set_agent_person).

-- readable_access_keys as 371-access-keys.sql states it, with the agents whose person the caller is.
-- By app_acts_as(), so an agent that acts for that person holds them too. A deleted agent counts:
-- what it saved is still there.
create or replace function readable_access_keys() returns uuid[]
  language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(k), '{}'::uuid[]) from (
    select app_acts_as() as k where app_acts_as() is not null
    union
    select p.id from principals p
     where p.workspace_id = app_workspace_id() and p.kind = 'agent'
       and p.person_principal_id = app_acts_as()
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

revoke execute on function readable_access_keys() from public;
grant execute on function readable_access_keys() to onebrain_app;

-- source_items_app as 374-access-sources.sql states it, with the sessions captured for an agent
-- whose person the caller is. Sessions only: a save holds a memory's exact text, which a rule may
-- come to hide from that person, and they did not write it.
select onebrain_deploy.policy('source_items', 'source_items_app', $ddl$
create policy source_items_app on source_items for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (case when (select readable_node_ids())[width_bucket(folder_node_id, (select readable_node_ids()))] = folder_node_id
              then true else false end
         or (folder_node_id is null and owner_principal_id = app_acts_as()))
    and (folder_node_id is null
         or not (select access_rules_active())
         or captured_by = app_acts_as()
         or (kind = 'session' and captured_by = any ((select readable_access_keys())::uuid[]))
         or (kind in ('session', 'upload') and (select access_rules_admin()))))
  with check (
    workspace_id = (select app_workspace_id())
    and (case when folder_node_id is null then owner_principal_id = app_acts_as()
              else can_write(folder_node_id) end))
$ddl$);

-- loop_sources_read as 374-access-sources.sql states it, by the policy above: a definer bypasses
-- row-level security, so the policy's rule is written here again. A change to that policy changes
-- this function in the same pull request.
create or replace function loop_sources_read(p_from timestamptz, p_tz text)
returns table (day date, sources integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select (e.updated_at at time zone p_tz)::date, count(distinct e.source_item_id)::integer
    from extractions e
    join source_items si on si.workspace_id = e.workspace_id and si.id = e.source_item_id
   where e.workspace_id = app_workspace_id() and e.state = 'done' and e.updated_at >= p_from
     and (si.folder_node_id in (select unnest((select readable_node_ids())))
          or (si.folder_node_id is null and si.owner_principal_id = app_acts_as()))
     and (si.folder_node_id is null
          or not (select access_rules_active())
          or si.captured_by = app_acts_as()
          or (si.kind = 'session'
              and si.captured_by = any ((select readable_access_keys())::uuid[]))
          or (si.kind in ('session', 'upload') and (select access_rules_admin())))
   group by 1
$$;

revoke execute on function loop_sources_read(timestamptz, text) from public;
grant execute on function loop_sources_read(timestamptz, text) to onebrain_app;

-- How many memories no person can see until the agent they came from has one (Agent.stuck,
-- packages/domain/src/types.ts): one row for each team agent without a person for an admin, none for
-- anyone else. A deleted agent has a row only while something is stuck with it. A definer, as
-- access_rules_covered (371-access-keys.sql) and for its reason: the memories show to nobody, so an
-- admin would count 0. By the key on the memory, which is what the person would hold, and live
-- memories only, as access_undecided (378-access-undecided.sql) counts them. Not by what still waits
-- for the check (waitsForCheck, packages/domain/src/access-rules/compare.ts): an unsure memory the
-- check is done with waits for nothing but a person, and is stuck the most.
--
-- Whoever's key a memory has while it waits is the person_id of its row, so those rows are what is
-- counted (369-counts.sql): exact below exact_below(), from there on an estimate.
create or replace function agents_stuck() returns table (agent_id uuid, stuck integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  with agent as (
    select p.id, p.workspace_id, p.deleted_at
      from principals p
     where p.workspace_id = app_workspace_id() and p.kind = 'agent' and p.owner_kind = 'workspace'
       and p.person_principal_id is null and access_rules_admin()
  ), held as materialized (
    select a.person_id, a.memory_id,
           row_number() over (partition by a.person_id order by a.memory_id) as nth,
           count(*) over (partition by a.person_id) as total
      from agent p
      join memory_access a on a.workspace_id = p.workspace_id and a.person_id = p.id
                          and a.state <> 'ruled'
  )
  select p.id, c.n
    from agent p
   cross join lateral (
     select counted(count(*), max(live.nth), max(live.total)) as n
       from (select h.nth, h.total
               from held h
              cross join lateral (
                select 1 from memories m
                 where m.id = h.memory_id and p.id = any (m.access_keys)
                   and m.status in ('unreviewed', 'accepted')
                   and (m.valid_to is null or m.valid_to > now())
                offset 0) m
              where h.person_id = p.id
              limit exact_below()) live) c
   where p.deleted_at is null or c.n > 0
$$;

revoke execute on function agents_stuck() from public;
grant execute on function agents_stuck() to onebrain_app;
