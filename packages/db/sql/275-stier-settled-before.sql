-- S-tier task 75: the dream pass does not settle a pair again after a person restored its loser.
-- S-tier task 123: only a person's restore stands; the pass settles a pair again after an agent's.
--
-- settlePair (packages/domain/src/dream/steps/contradictions.ts) retires the loser and records
-- memory.settle on it, with { runId, winner, loser } in its detail. When the winner already
-- supersedes another memory, supersedes_id cannot name the loser too, and that event is the only
-- trace of the settle. The loop's role reads no audit event (96-loop-audit-insert.sql), so these
-- definer functions answer only booleans and memory ids of the current workspace, no detail.
--
-- A person's restore is the trust tiers' rule for a person's save (223-stier-trust-tiers.sql): its
-- actor is a person (principals.kind = 'user') and the event came through the web app
-- (audit_events.via = 'rest'). A restore through the CLI, MCP, the Mac app, another token, or with
-- no channel recorded is an agent's. Safe to run again.

-- Whether the two were settled and that settle stands: the latest memory.settle that names them,
-- either way round, or else one superseding the other (a settle, a merge or a time rewrite), and
-- no agent's restore of its loser since. The loser's latest memory.restore after the settle (any,
-- for a supersedes_id) decides: none or a person's, the pair stays as it is; an agent's, the step
-- settles it again as a new pair. The settle lookup reads audit_events_settle_forget_idx
-- (290-stier-audit-resource-index.sql) and the restore lookup audit_events_restore_idx
-- (284-stier-dream-time.sql). The image before task 123 calls this with the same arguments.
create or replace function settled_before(p_a uuid, p_b uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with settle as (
    select s.loser, s.seq from (
      (select e.resource_id as loser, e.seq from audit_events e
        where e.workspace_id = app_workspace_id()
          and e.action = 'memory.settle' and e.resource_kind = 'memory'
          and ((e.resource_id = p_a and e.detail ->> 'winner' = p_b::text)
               or (e.resource_id = p_b and e.detail ->> 'winner' = p_a::text))
        order by e.seq desc limit 1)
      union all
      select m.supersedes_id, 0::bigint from memories m
       where m.workspace_id = app_workspace_id() and m.id in (p_a, p_b)
         and m.supersedes_id in (p_a, p_b)) s
    order by s.seq desc limit 1
  )
  select exists (
    select 1 from settle s
     where not coalesce((
       select not (r.via is not distinct from 'rest' and exists (
                     select 1 from principals p where p.id = r.actor_principal_id and p.kind = 'user'))
         from audit_events r
        where r.workspace_id = app_workspace_id() and r.action = 'memory.restore'
          and r.resource_id = s.loser and r.seq > s.seq
        order by r.seq desc limit 1), false))
$$;

revoke execute on function settled_before(uuid, uuid) from public;
grant execute on function settled_before(uuid, uuid) to onebrain_loop;

-- The memories of the loop's workspace whose latest memory.restore is an agent's and came at or
-- after p_since: the contradiction step reads them again with the memories saved since its last
-- finished pass (newSinceLastPass), so a loser an agent brought back meets its winner again.
create or replace function loop_agent_restored(p_since timestamptz) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select r.resource_id from (
    select distinct on (e.resource_id) e.resource_id, e.occurred_at, e.via, e.actor_principal_id
      from audit_events e
     where e.workspace_id = (select app_workspace_id()) and e.action = 'memory.restore'
     order by e.resource_id, e.seq desc) r
   where r.occurred_at >= p_since
     and not (r.via is not distinct from 'rest' and exists (
                select 1 from principals p where p.id = r.actor_principal_id and p.kind = 'user'))
$$;

revoke execute on function loop_agent_restored(timestamptz) from public;
grant execute on function loop_agent_restored(timestamptz) to onebrain_loop;
