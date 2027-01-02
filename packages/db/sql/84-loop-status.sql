-- GET loop/status (loop task 08). Safe to run again.
--
-- The status counts the whole workspace, but an admin's own transaction cannot see another person's
-- private sources and memories (source_items_app, memories_app in 32-access-fast.sql), nor, once
-- 78-private-improvements.sql is in, their private proposals. This definer function returns four
-- counts for the caller's workspace and nothing else: no row, no id, no text. It answers a workspace
-- admin who is a person only; is_workspace_admin() checks the caller itself, so no agent passes.
create or replace function loop_status_counts(p_since timestamptz)
returns table (sources_waiting integer, memories_this_month integer,
               proposals_pending integer, proposals_applied integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws constant uuid := app_workspace_id();
  v_on boolean;
  v_on_since timestamptz;
  v_agent uuid;
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin reads the loop status' using errcode = 'OB403';
  end if;
  select s.enabled, s.enabled_at, s.agent_id into v_on, v_on_since, v_agent
    from loop_settings s where s.workspace_id = v_ws;
  return query select
    -- Sources the loop has in hand, once each however many windows they have (extracted: candidates
    -- wait for the merge job), and, while it is on, the sources its next tick will take: session and
    -- upload, since switch-on, with no row, private or in a folder that is not deleted (sourceIsLive).
    ((select count(distinct e.source_item_id) from extractions e
       where e.workspace_id = v_ws and e.state in ('queued', 'submitted', 'extracted'))
     + (select count(*) from source_items si
         where coalesce(v_on, false) and si.workspace_id = v_ws
           and si.kind in ('session', 'upload') and si.created_at >= v_on_since
           and (si.folder_node_id is null or exists (
                 select 1 from nodes f
                  where f.workspace_id = si.workspace_id and f.id = si.folder_node_id
                    and f.deleted_at is null))
           and not exists (select 1 from extractions e
                            where e.workspace_id = v_ws and e.source_item_id = si.id)))::integer,
    (select count(*) from memories m
      where m.workspace_id = v_ws and m.author_principal_id = v_agent
        and m.created_at >= p_since)::integer,
    (select count(*) from improvements i
      where i.workspace_id = v_ws and i.proposed_by = v_agent and i.status = 'pending')::integer,
    -- A direct apply may leave decided_at empty; its creation is then when it was applied.
    (select count(*) from improvements i
      where i.workspace_id = v_ws and i.proposed_by = v_agent and i.status = 'accepted'
        and coalesce(i.decided_at, i.created_at) >= p_since)::integer;
end $$;

revoke execute on function loop_status_counts(timestamptz) from public;
grant execute on function loop_status_counts(timestamptz) to onebrain_app;

-- lastRun reads the latest of these two events of a workspace; without this it walks the whole log.
select onebrain_deploy.index($ddl$
create index if not exists audit_events_loop_run_idx on audit_events (workspace_id, seq)
  where action in ('loop.first_pass', 'loop.old_sources')
$ddl$);
