-- Web wiring, Stage 3 (DEV-11994): the five tables of drizzle/0010_web_stage3_tables.sql. Row-level
-- security, one policy per role and command, and the grants. 0000's default privileges gave
-- onebrain_app and onebrain_worker all four privileges on each new table and onebrain_loop none;
-- this file takes back what nobody should hold. Safe to run again.
--
-- The API role gets one policy per command, never one "for all": with "readable" as its using and
-- "writable" as its with check, a delete and the old row of an update would ask only "readable",
-- so a viewer could delete a row or move it onto a node they write. A later file that narrows one
-- of these replaces the policy of the same name.
--
-- "The caller can read the node" is asked as 102-readable-once.sql, 3. says: looked up in the sorted
-- set, but for folder_reviewers, which hashes the set once a statement (32-access-fast.sql). The set
-- agrees with node_access(node_id) is not null (30-access.sql) and holds no deleted node, so the rows of
-- a deleted file or folder show to nobody until a restore brings it back.

do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
  readable constant text := 'case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id then true else false end';
begin
  foreach t in array array[
    'file_blobs', 'node_meta', 'folder_reviewers', 'activity_daily', 'activity_cursor'
  ] loop
    perform onebrain_deploy.row_security(t);
    -- The worker: its own workspace's rows. Its grants below say which command.
    perform onebrain_deploy.policy(t, t || '_worker', format('create policy %I on %I for all to onebrain_worker using (%s) with check (%s)', t || '_worker', t, wall, wall));
  end loop;

  -- Rows that hang off one node are read with the node.
  foreach t in array array['file_blobs', 'node_meta'] loop
    perform onebrain_deploy.policy(t, t || '_app', format('create policy %I on %I for select to onebrain_app using (%s and %s)', t || '_app', t, wall, readable));
  end loop;
  perform onebrain_deploy.policy('folder_reviewers', 'folder_reviewers_app', format('create policy folder_reviewers_app on folder_reviewers for select to onebrain_app using (%s and node_id in (select unnest((select readable_node_ids()))))', wall));
end $$;

-- file_blobs: added with write on the file. No request changes a row, and none removes one but a
-- board's save, which lets go of that board's older saves (originals_prune_board,
-- 105-originals-sweep.sql): an original is as immutable as the file version it came with
-- (30-access.sql does the same for file_versions). Rows go when their node is purged or their
-- workspace deleted, by cascade, and a board's old saves also go by the nightly originals sweep.
select onebrain_deploy.policy('file_blobs', 'file_blobs_app_insert', $ddl$
create policy file_blobs_app_insert on file_blobs for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()) and can_write(node_id))
$ddl$);

-- node_meta: written with write on the node. An update needs it on the node the row was on and on
-- the node it ends on. Which field needs manage is the domain's rule (sensitivity, review dates).
select onebrain_deploy.policy('node_meta', 'node_meta_app_insert', $ddl$
create policy node_meta_app_insert on node_meta for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()) and can_write(node_id))
$ddl$);
select onebrain_deploy.policy('node_meta', 'node_meta_app_update', $ddl$
create policy node_meta_app_update on node_meta for update to onebrain_app
  using (workspace_id = (select app_workspace_id()) and can_write(node_id))
  with check (workspace_id = (select app_workspace_id()) and can_write(node_id))
$ddl$);
select onebrain_deploy.policy('node_meta', 'node_meta_app_delete', $ddl$
create policy node_meta_app_delete on node_meta for delete to onebrain_app
  using (workspace_id = (select app_workspace_id()) and can_write(node_id))
$ddl$);

-- folder_reviewers: written only by a manager of the folder.
select onebrain_deploy.policy('folder_reviewers', 'folder_reviewers_app_insert', $ddl$
create policy folder_reviewers_app_insert on folder_reviewers for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()) and can_manage(node_id))
$ddl$);
select onebrain_deploy.policy('folder_reviewers', 'folder_reviewers_app_update', $ddl$
create policy folder_reviewers_app_update on folder_reviewers for update to onebrain_app
  using (workspace_id = (select app_workspace_id()) and can_manage(node_id))
  with check (workspace_id = (select app_workspace_id()) and can_manage(node_id))
$ddl$);
select onebrain_deploy.policy('folder_reviewers', 'folder_reviewers_app_delete', $ddl$
create policy folder_reviewers_app_delete on folder_reviewers for delete to onebrain_app
  using (workspace_id = (select app_workspace_id()) and can_manage(node_id))
$ddl$);

-- activity_daily: every member reads the workspace's counts; the domain function decides which
-- of them a caller is shown. Only the rollup job writes them.
select onebrain_deploy.policy('activity_daily', 'activity_daily_app', $ddl$
create policy activity_daily_app on activity_daily for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);

-- activity_cursor is the worker's alone. Every table has a policy for the API role
-- (packages/db/test/rls.test.ts); it holds no privilege here, and this policy admits no row.
select onebrain_deploy.policy('activity_cursor', 'activity_cursor_app', $ddl$
create policy activity_cursor_app on activity_cursor for select to onebrain_app using (false)
$ddl$);

-- Grants. Revoking a table privilege also drops its column grants, so this is safe to run again.
revoke all on file_blobs, node_meta, folder_reviewers, activity_daily, activity_cursor
  from onebrain_app, onebrain_worker, onebrain_loop;
grant select, insert on file_blobs to onebrain_app;
grant select, insert, update, delete on node_meta, folder_reviewers to onebrain_app;
grant select on activity_daily to onebrain_app;
-- The worker reads the three node tables, removes an original's row, and owns the rollup's two.
grant select on file_blobs, node_meta, folder_reviewers to onebrain_worker;
grant delete on file_blobs to onebrain_worker;
grant select, insert, update, delete on activity_daily, activity_cursor to onebrain_worker;
