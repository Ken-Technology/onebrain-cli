-- S-tier task 107: the derived fix finds the memory that won a dream settle.
--
-- settlePair (packages/domain/src/dream/steps/contradictions.ts) retires the loser and records
-- memory.settle on it, with { runId, winner, loser } in its detail. When the winner already
-- supersedes another memory, supersedes_id cannot name the loser too, and that event is the only
-- trace of which memory replaced it. The fix job (readFix in packages/domain/src/loop/propose/fix.ts)
-- asks this about its stale memories that no live memory supersedes, so it corrects the file to the
-- winner's text instead of only taking the old claim out. The loop's role reads no audit event
-- (96-loop-audit-insert.sql), so this answers ids only: for each memory given that a memory.settle
-- event in the current workspace names as its loser, the winner of the latest such event. A winner
-- that is not an id is skipped, never cast. It reads audit_events_settle_forget_idx on (workspace_id,
-- resource_id) for memory.settle (290-stier-audit-resource-index.sql); a fix job asks once, as
-- settled_before (275-stier-settled-before.sql) asks once per settle. Safe to run again.
create or replace function settled_winners(p_losers uuid[])
returns table (loser_id uuid, winner_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct on (e.resource_id) e.resource_id, (e.detail ->> 'winner')::uuid
    from audit_events e
   where e.workspace_id = app_workspace_id()
     and e.action = 'memory.settle' and e.resource_kind = 'memory'
     and e.resource_id = any (p_losers)
     and e.detail ->> 'winner' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   order by e.resource_id, e.seq desc
$$;

revoke execute on function settled_winners(uuid[]) from public;
grant execute on function settled_winners(uuid[]) to onebrain_loop;
