-- S-tier D23, task 147 (DEV-16888): the loop's self-revert reaches a file the loop created. The
-- revert of a change that wrote a file's first version deletes the file, as a person's delete does
-- (deleteNode, packages/domain/src/tree/delete.ts): deleted_at stamped on the node, its versions
-- kept, so a person with edit on it brings it back from the deleted items (104-deleted.sql) for 30
-- days. The loop role may not soft-delete a node (loop_keep_node_place, 71-loop-role.sql); like
-- drop_superseded_targets (99-loop-drop-deleted-targets.sql) this is its one way, and it reaches
-- one file only:
--   the improvement is the loop's own, accepted, shared (private_to null), not reverted, and wrote
--   version 1 of a file from version 0;
--   the file is live and still at that version 1, which that improvement wrote: nobody, the loop
--   included, wrote it since.
-- Anything else answers false and changes nothing; the caller hands such a change to the derived
-- fix instead (packages/domain/src/loop/tick/revert.ts). Safe to run again.
create or replace function loop_delete_created_file(p_improvement uuid) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_node uuid;
begin
  update nodes n set deleted_at = now()
    from improvements i
   where i.id = p_improvement and i.workspace_id = v_ws
     and i.proposed_by = loop_agent_id() and i.status = 'accepted'
     and i.private_to is null and i.shared_by is null and i.reverted_at is null
     and i.base_version = 0 and i.applied_version = 1
     and n.workspace_id = v_ws and n.id = i.node_id and n.kind = 'file'
     and n.deleted_at is null and n.current_version = 1
     and exists (select 1 from file_versions v
                  where v.workspace_id = v_ws and v.node_id = n.id and v.version = 1
                    and v.improvement_id = i.id)
  returning n.id into v_node;
  return v_node is not null;
end $$;

revoke execute on function loop_delete_created_file(uuid) from public;
-- The revert step only, as the loop inside withLoop.
grant execute on function loop_delete_created_file(uuid) to onebrain_loop;
