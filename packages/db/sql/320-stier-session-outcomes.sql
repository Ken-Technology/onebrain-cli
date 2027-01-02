-- S-tier task 202 (DEV-17392): the loop marked a session whose outcomes it recorded, in
-- source_items.outcomes_at. Since 0.4.0 nothing records them, and the loop sets the column when it
-- has read a session's first window (loop/extract.ts). The loop may set that column alone: the
-- rest of a source stays the writer's. 71-loop-role.sql revokes everything from the loop first,
-- column grants included, and this file sorts after it, so the grant is given again on every run.
-- source_items_loop (71-loop-role.sql) lets it select the rows; this policy lets it update them,
-- inside the workspace. Safe to run again.
grant update (outcomes_at) on source_items to onebrain_loop;

select onebrain_deploy.policy('source_items', 'source_items_loop_update', $ddl$
create policy source_items_loop_update on source_items for update to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
