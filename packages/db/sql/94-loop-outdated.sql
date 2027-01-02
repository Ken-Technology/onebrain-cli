-- Loop task 38: a pending loop proposal does not outlive the memories it cites, and a superseded
-- proposal on a file with no version yet frees its memories. Safe to run again.
--
-- Like restricted_evidence (77-settle-improvement.sql), the functions here filter every table by
-- app_workspace_id() and look only at the loop's own proposals (loop_agent_id(), 72-loop-agent.sql).
-- None of them returns content.

-- Whether what a loop change wrote from memory p_memory may no longer stand in a file of the
-- current workspace: the memory is gone or no longer live, or it is tier 6, or it is one of
-- p_moved. Live is what search counts (packages/domain/src/search/query.ts): status unreviewed or
-- accepted, and valid_to null or ahead. Tier 6 (untrusted) never applies to a file (S-tier D7),
-- even while it is live: the instruction scan and a source delete move memories there.
-- p_moved is restricted_evidence of the change that wrote the claim (77-settle-improvement.sql):
-- the memories it may no longer feed its file from; '{}' leaves that test out. The one test for
-- every place that asks (task 209, DEV-17400): outdated_evidence below, restored_fix_rows
-- (312-stier-restore-reopens-fixes.sql), and the revert's hold
-- (packages/domain/src/loop/tick/revert.ts). As the caller, who reads the workspace's memories:
-- the definer functions here as their owner, and the loop role.
create or replace function memory_off_files(p_memory uuid, p_moved uuid[]) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(p_memory = any (p_moved), false) or not exists (
    select 1 from memories m
     where m.workspace_id = app_workspace_id() and m.id = p_memory
       and m.status in ('unreviewed', 'accepted')
       and (m.valid_to is null or m.valid_to > now())
       and coalesce(m.source_tier, 4) <> 6)
$$;

-- The cited memories of a loop proposal that may no longer stand in a file, sorted
-- (memory_off_files, with no moved test): corrected (a merge that answers corrects retires the
-- older memory), forgotten, rejected, past their valid_to, gone, or at tier 6. Empty when none
-- are, and for an improvement that is not the loop's or not in the current workspace. The tick
-- supersedes such a proposal as outdated (tick/lifecycle.ts), the gate's apply refuses it
-- (loop/propose/direct.ts) and core's accept refuses it (loop/hooks/evidence-check.ts): the same
-- answer for all, whoever asks.
create or replace function outdated_evidence(p_improvement uuid) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(c.id order by c.id), '{}'::uuid[])
    from improvements i
    cross join lateral unnest(cited_memory_ids(i.citations)) as c(id)
   where i.id = p_improvement and i.workspace_id = app_workspace_id()
     and i.proposed_by = loop_agent_id()
     and memory_off_files(c.id, '{}')
$$;

-- After the tick superseded a loop proposal (supersede in tick/lifecycle.ts): deletes the
-- memory_targets rows on its node that must not wait there again, among the rows of its cited
-- memories that it holds or that nobody holds.
--   A memory that is no longer live (outdated_evidence): a retired memory is never drafted.
--   Every cited memory, when the node has no version yet (the file a new-file or new-skill proposal
--   made): dueTargets drafts only a file at version 1 or more and untargetedMemories takes only a
--   memory with no row, so a row left there would keep the memory from every draft for good.
-- Then, on such a node, the empty file goes as core's dismiss removes it (improvements/dismiss.ts):
-- a file at version 0 with no proposal left pending is soft-deleted. The loop role may not delete a
-- row of memory_targets nor soft-delete a node (71-loop-role.sql); this is its one way, and it
-- reaches nothing else. 0, with nothing changed, unless the improvement is the loop's, in the
-- current workspace, and superseded. Returns the number of rows deleted.
create or replace function drop_superseded_targets(p_improvement uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_imp improvements%rowtype;
  v_unversioned boolean;
  v_dropped integer;
begin
  select * into v_imp from improvements
   where id = p_improvement and workspace_id = v_ws and proposed_by = loop_agent_id()
     and status = 'superseded';
  if not found then
    return 0;
  end if;
  select coalesce(n.current_version, 0) = 0 into v_unversioned
    from nodes n where n.workspace_id = v_ws and n.id = v_imp.node_id;
  delete from memory_targets t
   where t.workspace_id = v_ws and t.node_id = v_imp.node_id
     and t.memory_id = any (cited_memory_ids(v_imp.citations))
     and (t.improvement_id = p_improvement or t.improvement_id is null)
     and (coalesce(v_unversioned, false) or t.memory_id = any (outdated_evidence(p_improvement)));
  get diagnostics v_dropped = row_count;
  if coalesce(v_unversioned, false) then
    update nodes set deleted_at = now()
     where workspace_id = v_ws and id = v_imp.node_id and deleted_at is null
       and kind = 'file' and coalesce(current_version, 0) = 0
       and not exists (select 1 from improvements i
                        where i.workspace_id = v_ws and i.node_id = v_imp.node_id
                          and i.status = 'pending');
  end if;
  return v_dropped;
end $$;

revoke execute on function memory_off_files(uuid, uuid[]), outdated_evidence(uuid),
  drop_superseded_targets(uuid) from public;
-- memory_off_files: the revert step (onebrain_loop); the definer functions call it as its owner.
grant execute on function memory_off_files(uuid, uuid[]) to onebrain_loop;
-- outdated_evidence: the tick (onebrain_loop) and core's accept in the reviewer's transaction
-- (onebrain_app).
grant execute on function outdated_evidence(uuid) to onebrain_loop, onebrain_app;
-- drop_superseded_targets: the tick only.
grant execute on function drop_superseded_targets(uuid) to onebrain_loop;
