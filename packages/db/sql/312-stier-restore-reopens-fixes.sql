-- S-tier D17, task 167 (DEV-17109): a restore of an old file version (restoreFile,
-- packages/domain/src/files/restore.ts) brings back what that version said, a claim the derived
-- fix took out included. The derived fix (packages/domain/src/loop/tick/fix-derived.ts) reads only
-- the cited memory_targets rows it has not handled yet (fixed_at null), and the fix that took the
-- claim out handled them. restoreFile calls reopen_restored_fixes in its transaction, after the new
-- version, so the next fixDerived tick checks the restored text: it opens a file's handled rows
-- again (restored_fix_rows)
--   whose memory may no longer stand in the file (memory_off_files, 94-loop-outdated.sql): no
--   longer live (forgotten, retired or superseded: fixDerived's own test), at tier 6 (S-tier D7;
--   task 209, DEV-17400), or moved where the file's readers cannot read it (made private, or put
--   in a folder they cannot reach: restricted_evidence of the row's change,
--   77-settle-improvement.sql; task 175, DEV-17181), and
--   whose change was applied at or before the restored version, so that version may hold its claim.
-- restricted_evidence runs once per change with a handled row on this one file (moved): one call
-- per row cost about 4 ms a row.
-- Task 191 (DEV-17385): an agent's restore, or any restore through MCP, that may bring such a claim
-- back is refused before anything is written (restore_reopens_fixes), whether or not a fix handled its
-- row (DEV-32644): the claim would stay in the file for good. A person's restore goes through, and
-- still opens the handled rows.
-- The API role only reads memory_targets (300-evidence-targets-probe.sql); this is its one write
-- there, and it reaches one file only: a live file of the caller's workspace whose current version
-- is a restore the caller wrote. The loop's own revert opens the same rows (applyRevert in
-- tick/revert.ts; tasks 162, 175 and 209). Safe to run again.

-- The ids of the handled rows on p_node of the caller's workspace that a restore of p_version
-- brings back, as above. The two definer functions below call it as its owner, and the revert
-- step as the loop role, for the version its revert wrote.
create or replace function restored_fix_rows(p_node uuid, p_version integer) returns setof uuid
language sql stable set search_path = public, pg_temp as $$
  with moved as materialized (
    select c.improvement_id as id, restricted_evidence(c.improvement_id) as ids
      from (select distinct improvement_id from memory_targets
             where workspace_id = app_workspace_id() and node_id = p_node and state = 'cited'
               and fixed_at is not null) c
  )
  select t.id from memory_targets t
    join improvements i on i.workspace_id = t.workspace_id and i.id = t.improvement_id
   where t.workspace_id = app_workspace_id() and t.node_id = p_node and t.state = 'cited'
     and t.fixed_at is not null
     and i.applied_version <= p_version
     and memory_off_files(t.memory_id, (select e.ids from moved e where e.id = i.id))
$$;

revoke execute on function restored_fix_rows(uuid, integer) from public;
-- applyRevert (tick/revert.ts), in the revert step's transaction.
grant execute on function restored_fix_rows(uuid, integer) to onebrain_loop;

create or replace function reopen_restored_fixes(p_node uuid, p_version integer) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  if not exists (
    select 1 from nodes n
      join file_versions v on v.workspace_id = n.workspace_id and v.node_id = n.id
                          and v.version = n.current_version
     where n.workspace_id = v_ws and n.id = p_node and n.kind = 'file' and n.deleted_at is null
       and v.change_kind = 'restore' and v.author_principal_id = app_principal_id()) then
    return;
  end if;
  update memory_targets t set fixed_at = null
   where t.workspace_id = v_ws
     and t.id in (select restored_fix_rows(p_node, p_version));
end $$;

revoke execute on function reopen_restored_fixes(uuid, integer) from public;
-- restoreFile only, as the caller inside withPrincipal.
grant execute on function reopen_restored_fixes(uuid, integer) to onebrain_app;

-- Whether a restore of p_version of p_node, a live file of the caller's workspace, may bring back what
-- a memory that may no longer stand in the file said: restoreFile asks before an agent's restore writes
-- anything (task 191). restored_fix_rows' rule for every memory that a change applied up to that version
-- cites. From the changes and not from memory_targets: a memory has one row there for the file, which
-- goes with the newest change that cites it, and none once it is erased; and nothing marks a row as
-- handled any more (DEV-32643). applied_version is the loop's own apply; a change a person accepted has
-- none, and is known by the version that names it (improvements/version.ts). The name and the shape stay,
-- as the release before asks the same function.
create or replace function restore_reopens_fixes(p_node uuid, p_version integer) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with applied as materialized (  -- restricted_evidence once per change, as in restored_fix_rows
    select cited_memory_ids(i.citations) as cited, restricted_evidence(i.id) as moved
      from improvements i
     where i.workspace_id = app_workspace_id() and i.node_id = p_node
       and coalesce(i.applied_version, (
             select min(v.version) from file_versions v
              where v.workspace_id = i.workspace_id and v.node_id = i.node_id
                and v.improvement_id = i.id)) <= p_version
  )
  select exists (
    select 1 from nodes n
     where n.workspace_id = app_workspace_id() and n.id = p_node and n.kind = 'file'
       and n.deleted_at is null)
     and exists (
       select 1 from applied a cross join lateral unnest(a.cited) as c(id)
        where memory_off_files(c.id, a.moved))
$$;

revoke execute on function restore_reopens_fixes(uuid, integer) from public;
-- restoreFile only, as the caller inside withPrincipal.
grant execute on function restore_reopens_fixes(uuid, integer) to onebrain_app;
