-- The loop's six tables (drizzle/0003_loop.sql): the two foreign keys Drizzle cannot write, one
-- policy per role, and the grants. 0000's default privileges gave onebrain_app and onebrain_worker
-- all four privileges on each new table and onebrain_loop none; this file narrows the first two
-- and 71-loop-role.sql grants the third by name. Safe to run again.

-- Both stay inside one workspace, and a delete nulls only the id column (see 04-foreign-keys.sql).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'extractions_batch_fk') then
    alter table extractions add constraint extractions_batch_fk
      foreign key (workspace_id, batch_id) references loop_batches (workspace_id, id)
      on delete set null (batch_id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'memory_targets_improvement_fk') then
    alter table memory_targets add constraint memory_targets_improvement_fk
      foreign key (workspace_id, improvement_id) references improvements (workspace_id, id)
      on delete set null (improvement_id);
  end if;
end $$;

do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  foreach t in array array[
    'loop_settings', 'extractions', 'memory_evidence', 'memory_targets', 'loop_batches', 'model_usage'
  ] loop
    perform onebrain_deploy.row_security(t);
    -- The worker reads them by workspace and writes none.
    perform onebrain_deploy.policy(t, t || '_worker', format('create policy %I on %I for select to onebrain_worker using (%s)', t || '_worker', t, wall));
    -- The loop reads and writes them by workspace; its grants say which command (71-loop-role.sql).
    perform onebrain_deploy.policy(t, t || '_loop', format('create policy %I on %I for all to onebrain_loop using (%s) with check (%s)', t || '_loop', t, wall, wall));
  end loop;

  -- The API reads these four only for a workspace admin (loop/settings, loop/status). A row names a
  -- source or a batch of another person's private session, so no other member's transaction sees one.
  foreach t in array array['loop_settings', 'extractions', 'loop_batches', 'model_usage'] loop
    perform onebrain_deploy.policy(t, t || '_app', format(
      'create policy %I on %I for all to onebrain_app using (%s and (select is_workspace_admin())) with check (%s and (select is_workspace_admin()))',
      t || '_app', t, wall, wall));
  end loop;

  -- Evidence and targets are seen with their memory, never without it. The subquery runs under
  -- memories_app (32-access-fast.sql), so a private memory's rows show to its owner alone, and a
  -- folder's rows to those who read the folder.
  foreach t in array array['memory_evidence', 'memory_targets'] loop
    perform onebrain_deploy.policy(t, t || '_app', format(
      'create policy %I on %I for select to onebrain_app using (%s and memory_id in (select id from memories))',
      t || '_app', t, wall));
  end loop;
end $$;

-- Grants. Revoking a table privilege also drops its column grants, so this is safe to run again.
revoke all on loop_settings, extractions, memory_evidence, memory_targets, loop_batches, model_usage
  from onebrain_app, onebrain_worker;
-- An admin saves the settings; nobody deletes the row (off is a row too).
grant select, insert, update on loop_settings to onebrain_app;
grant select on memory_evidence, memory_targets, loop_batches, model_usage to onebrain_app;
-- Every column but candidates_enc: a window's candidates are the loop's working copy of a source.
grant select (id, workspace_id, source_item_id, ordinal, state, batch_id, attempts, model,
              error_kind, created_at, updated_at) on extractions to onebrain_app;
grant select on loop_settings, extractions, memory_evidence, memory_targets, loop_batches, model_usage
  to onebrain_worker;
