-- The loop's role writes audit events and reads none. 71-loop-role.sql keeps it away from
-- everything that says who may see what, and since 92-access-audit.sql the audit log says exactly
-- that: the before and after rows of grants, group members, workspace members and agent keys are
-- in its detail. Loop code never selects audit_events: recordAudit is an insert with no returning,
-- and the chain trigger (03-audit.sql) is a definer function that reads the last row as the owner.
--
-- 71 runs before this file in the same transaction (migrate.ts), so its select grant and its
-- for-all policy are never live. Replaces 71's policy of the same name with its write half alone.
-- Safe to run again.
revoke select on audit_events from onebrain_loop;

select onebrain_deploy.policy('audit_events', 'audit_events_loop', $ddl$
create policy audit_events_loop on audit_events for insert to onebrain_loop
  with check (workspace_id = (select app_workspace_id())
              and actor_principal_id = (select app_principal_id()))
$ddl$);
