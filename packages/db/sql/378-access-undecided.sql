-- DEV-32641: how many memories of the workspace are undecided now: each shows to the one person it
-- came from, or to the one an admin picked for the team agent that saved it
-- (377-agent-person-keys.sql), or to nobody. For the admin screen of the access rules (countUndecided,
-- packages/domain/src/access-rules/undecided.ts). Safe to run again.
--   waiting  the check has not come to it yet
--   unsure   the model could not tell. Also one a person decided about, once it holds the key of a
--            person again: the model was unsure about a rule that came later (set_memory_access,
--            371-access-keys.sql)
-- Zeros for anyone but an admin, and a definer, as access_rules_covered(): the admin sees none of
-- these memories, so two numbers are all it tells them. Live memories only, as there.
--
-- It finds the rows of these states by memory_access_state_idx and looks up the memory of each, the
-- first exact_below() of either kind (369-counts.sql): exact below that, from there on an estimate. The
-- "offset 0" keeps it at that: as a plain join the planner read all of memories for 22,000 rows. Each of
-- them looked up, a page took longer with every memory saved while learning was off.
create or replace function access_undecided() returns table (waiting integer, unsure integer)
  language sql stable security definer set search_path = public, pg_temp as $$
  with undecided as materialized (
    select a.workspace_id, a.memory_id, a.state = 'pending' as waits, a.state = 'overruled' as chosen,
           row_number() over (partition by a.state = 'pending' order by a.memory_id) as nth,
           count(*) over (partition by a.state = 'pending') as total
      from memory_access a
     where a.workspace_id = (select app_workspace_id()) and (select access_rules_admin())
       and a.state in ('pending', 'unsure', 'overruled')
  ), counts as (
    select kind.waits, counted(count(live.nth), max(live.nth), max(live.total)) as n
      from (values (true), (false)) as kind (waits)
      left join lateral (
        select u.nth, u.total
          from undecided u
         cross join lateral (
           select l.access_keys from memories l
            where l.id = u.memory_id and l.status in ('unreviewed', 'accepted')
              and (l.valid_to is null or l.valid_to > now())
           offset 0) m
         where u.waits = kind.waits
           and (not u.chosen
                or exists (select 1 from unnest(m.access_keys) as k
                            where not exists (select 1 from access_rules r
                                               where r.workspace_id = u.workspace_id and r.id = k)))
         limit exact_below()) live on true
     group by kind.waits
  )
  select max(c.n) filter (where c.waits), max(c.n) filter (where not c.waits) from counts c
$$;

revoke execute on function access_undecided() from public;
grant execute on function access_undecided() to onebrain_app;
