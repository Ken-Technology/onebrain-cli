-- S-tier task 84: the dream pass's time step (packages/domain/src/dream/steps/time.ts) does not
-- undo a person's restore. Without this, a memory a person restored after the step rewrote it is
-- read again a week later, the model writes the same rewrite, and the step retires the memory into
-- it again, every week. Safe to run again.
--
-- The loop's role reads no audit event (96-loop-audit-insert.sql: the log holds the before and
-- after of grants, members and keys). This definer function answers only memory ids of the loop's
-- workspace: each live memory whose latest memory.restore event is newer than its last time check
-- (time_checked_at, null when the step never looked at it) and is a person's. The step never marks
-- such a memory checked again, so the restore stays newer and the memory stays as the person left
-- it. S-tier task 123: a person's restore is the trust tiers' rule for a person's save
-- (223-stier-trust-tiers.sql): its actor is a person and it came through the web app (via rest).
-- A memory an agent restored (or a person through the CLI, MCP, the Mac app or another token) is
-- read and rewritten again, as is the contradiction step's loser (275-stier-settled-before.sql).
create or replace function loop_time_restored()
returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select m.id
    from (select distinct on (e.resource_id) e.resource_id, e.occurred_at, e.via,
                 e.actor_principal_id
            from audit_events e
           where e.workspace_id = (select app_workspace_id()) and e.action = 'memory.restore'
           order by e.resource_id, e.seq desc) r
    join memories m on m.workspace_id = (select app_workspace_id()) and m.id = r.resource_id
   where m.status in ('unreviewed', 'accepted') and m.valid_to is null
     and r.occurred_at > coalesce(m.time_checked_at, '-infinity'::timestamptz)
     and r.via is not distinct from 'rest'
     and exists (select 1 from principals p where p.id = r.actor_principal_id and p.kind = 'user')
$$;

revoke execute on function loop_time_restored() from public;
grant execute on function loop_time_restored() to onebrain_loop;

-- Restores are few; this keeps the step from reading a workspace's whole log on each run.
select onebrain_deploy.index($ddl$
create index if not exists audit_events_restore_idx on audit_events (workspace_id, resource_id)
  where action = 'memory.restore'
$ddl$);
