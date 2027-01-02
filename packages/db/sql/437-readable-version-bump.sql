-- DEV-35560: a file's new version no longer makes its transaction work out the readable set again.
-- Nothing here changes who reads what, or when a change to access counts. Safe to run again.
--
-- 342-readable-after-write.sql marks a transaction that changes nodes, grants, group_members or
-- workspace_members (app.readable_written), and from then on every policy computes the caller's
-- readable set anew, each time it asks: the set kept until then may no longer be the set. Its
-- trigger on nodes fired for every update. A file write ends with
--   update nodes set current_version = $1, updated_at = $2 where id = $3 returning ...
-- which changes nothing the set is made of, and marked the transaction all the same. The statements
-- behind it (the update's own check and answer, the file's name, the skill above it, its original)
-- then computed the set at every ask of a policy, twice a table since DEV-35179: 9 computations for
-- one new version through putFile in a snapshot that never changes, where 1 does (domain/test/files/
-- put-readable-once.test.ts), about 35 ms each on a big server, where
-- far more versions are written than files made.
--
-- What the set is made of in nodes (readable_node_ids_now, 102-readable-once.sql): id, workspace_id,
-- deleted_at, access, ancestors, visibility and owner_principal_id. So:
--
-- 1. An insert, a delete and a truncate mark as before, before their first row.
-- 2. An update marks before its first row, as before, unless all it sets is current_version and
--    updated_at: the trigger names every other column, the seven above and the six the set does not
--    read too (parent_id, kind, name, path, write_policy, created_at), so only a statement that
--    could never have changed the set is let through. A column added to nodes is in neither list:
--    db/test/readable-version-bump.test.ts fails until it is in one.
-- 3. Whatever an update's statement names, a row of it whose seven columns differ from before marks
--    as well (a row trigger that rewrote one of them, which none does today). That is after the
--    statement, and enough: a statement never sees its own changes, so the set it asked for while it
--    ran is the set from before either way, and the next statement computes.
--    The mark is already on for every update that 2. marks, so this one costs such an update one
--    comparison a row and queues nothing.
-- 4. A transaction that keeps its set to its end (app.readable_per_request, 255-stier-latency.sql)
--    keeps it by snapshot from an update that sets current_version or updated_at on: the setting goes
--    to 'off' for the rest of the transaction. With 342's trigger such a transaction computed at
--    every ask from there on, so what another transaction committed counted at its next statement.
--    It still does: a commit is a new snapshot, and the set of a snapshot is computed. A transaction
--    that sets app.readable_per_request again after that keeps the set of that moment, which none
--    does: search and the memory list set it and write no version.
select onebrain_deploy.trigger('nodes', 'nodes_readable_written', $ddl$
create trigger nodes_readable_written before insert or delete or truncate on nodes
  for each statement execute function readable_written()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_readable_changed', $ddl$
create trigger nodes_readable_changed
  before update of id, workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                   visibility, access, write_policy, deleted_at, created_at
  on nodes for each statement execute function readable_written()
$ddl$);

select onebrain_deploy.trigger('nodes', 'nodes_readable_row', $ddl$
create trigger nodes_readable_row after update on nodes for each row
  when (current_setting('app.readable_written', true) is distinct from 'on'
        and (old.id, old.workspace_id, old.deleted_at, old.access, old.ancestors, old.visibility,
             old.owner_principal_id)
            is distinct from
            (new.id, new.workspace_id, new.deleted_at, new.access, new.ancestors, new.visibility,
             new.owner_principal_id))
  execute function readable_written()
$ddl$);

-- Not a definer, as readable_written(): any role may set its own transaction's setting.
create or replace function readable_version_written() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_setting('app.readable_per_request', true) = 'on' then
    perform set_config('app.readable_per_request', 'off', true);
  end if;
  return null;
end $$;
revoke execute on function readable_version_written() from public;

select onebrain_deploy.trigger('nodes', 'nodes_readable_version', $ddl$
create trigger nodes_readable_version before update of current_version, updated_at on nodes
  for each statement execute function readable_version_written()
$ddl$);
