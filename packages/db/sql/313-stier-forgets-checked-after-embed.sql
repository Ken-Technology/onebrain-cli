-- S-tier task 176 (D16): a save the embedder gave no vector was checked against what was forgotten
-- by its dedupe key alone. Once the chunk job or the sweep's fill pass stores its first vector,
-- retireRestatedSaves (packages/domain/src/loop/forgotten.ts) checks it again by that vector, as
-- one-brain, and forgets it when it restates a forget. A person's restore in the web app is the
-- person's decision, as for the dream time step (loop_time_restored, 284-stier-dream-time.sql):
-- a memory whose latest memory.restore is one is never forgotten again that way. Safe to run again.
--
-- The loop's role reads no audit event (96-loop-audit-insert.sql), so this definer function
-- answers one boolean about one memory of the loop's workspace: whether its latest memory.restore
-- event is a person's through the web app (the trust tiers' rule, 223-stier-trust-tiers.sql: the
-- actor is a person and the event came through 'rest'). It reads audit_events_restore_idx (284-).
create or replace function loop_person_restored(p_memory uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select e.via is not distinct from 'rest'
           and exists (select 1 from principals p
                        where p.id = e.actor_principal_id and p.kind = 'user')
      from audit_events e
     where e.workspace_id = (select app_workspace_id()) and e.action = 'memory.restore'
       and e.resource_id = p_memory
     order by e.seq desc
     limit 1), false)
$$;

revoke execute on function loop_person_restored(uuid) from public;
grant execute on function loop_person_restored(uuid) to onebrain_loop;
