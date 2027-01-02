-- S-tier task 184 (DEV-17355): the checks that call no model run in every workspace, loop on or
-- off. The tick and the dream pass run them where the loop is on (loop_workspaces(),
-- 72-loop-agent.sql); where it is off, or was never on, the settle job
-- (packages/domain/src/loop/settle-everywhere.ts) runs the instruction scan (task 202), and the
-- hourly dream check
-- (packages/domain/src/dream/tick.ts) the archive. Safe to run again.

-- The workspaces where those checks run with the loop off: the key is active, the loop is not on
-- (the tick and the dream pass have the others), and one of them may find work there:
-- - the dream archive step: an unreviewed live memory of tier 3 or higher (a null tier reads as 4)
--   at least p_archive_days old;
-- - the self-revert step: a change the loop applied while it was on (its agent proposed it, origin
--   not fix, reverify or revert) that is not reverted, nor handed to the derived fix;
-- - the renewal of an overdue file: a live file with a version whose review date passed (UTC), or
--   that was reviewed, else created, at least p_reverify_days ago;
-- - the one-time instruction scan of its memories (task 202, 321-stier-instruction-scan.sql): a
--   workspace whose scan has not finished (loop_settings.instruction_scan_done_at) that holds a
--   memory.
-- Each test is wider than its step's own, which reads the rows again. Each workspace named gets a
-- live one-brain agent and a settings row if it has none, as loop_settle_workspaces() makes them,
-- with the loop left off and no cap: withLoop acts as that agent, and with no cap nothing is spent.
-- A workspace whose agent name is taken (23505) is passed over. It crosses workspaces, so it is a
-- definer function granted to onebrain_loop only. Ids only.
create or replace function loop_tend_workspaces(p_archive_days integer, p_reverify_days integer)
  returns setof uuid
  language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid;
  v_agent uuid;
begin
  for v_ws in
    select w.id
      from workspaces w
      join workspace_keys k on k.workspace_id = w.id and k.state = 'active'
      left join loop_settings s on s.workspace_id = w.id
     where not coalesce(s.enabled, false)
       and (exists (
              select 1 from memories m
               where m.workspace_id = w.id and m.status = 'unreviewed' and m.valid_to is null
                 and coalesce(m.source_tier, 4) >= 3
                 and m.created_at <= now() - make_interval(days => p_archive_days))
            or exists (
              select 1 from improvements i
               where i.workspace_id = w.id and i.proposed_by = s.agent_id
                 and i.status = 'accepted' and i.applied_version is not null
                 and i.origin is not null and i.origin not in ('fix', 'reverify', 'revert')
                 and (i.reverted_by is null
                      or exists (select 1 from improvements r
                                  where r.workspace_id = i.workspace_id and r.id = i.reverted_by
                                    and r.status = 'superseded')))
            or exists (
              select 1 from nodes n
                left join node_meta nm on nm.workspace_id = n.workspace_id and nm.node_id = n.id
               where n.workspace_id = w.id and n.kind = 'file' and n.deleted_at is null
                 and n.current_version > 0
                 and (nm.review_by < (now() at time zone 'utc')::date
                      or coalesce(nm.reviewed_at, n.created_at)
                         <= now() - make_interval(days => p_reverify_days)))
            or (s.instruction_scan_done_at is null
                and exists (select 1 from memories m where m.workspace_id = w.id)))
     order by w.id
  loop
    begin
      insert into loop_settings (workspace_id) values (v_ws) on conflict (workspace_id) do nothing;
      -- An admin who switches the loop on now takes turns with this (ensure_loop_agent).
      perform 1 from loop_settings where workspace_id = v_ws for update;
      if not exists (select 1 from loop_settings s
                       join principals p on p.id = s.agent_id and p.kind = 'agent'
                                        and p.workspace_id = s.workspace_id and p.deleted_at is null
                      where s.workspace_id = v_ws) then
        insert into principals (kind, display_name, workspace_id, owner_kind)
        values ('agent', 'one-brain', v_ws, 'workspace')
        returning id into v_agent;
        update loop_settings set agent_id = v_agent, updated_at = now() where workspace_id = v_ws;
      end if;
    exception when unique_violation then
      continue;
    end;
    return next v_ws;
  end loop;
end $$;

revoke execute on function loop_tend_workspaces(integer, integer) from public;
grant execute on function loop_tend_workspaces(integer, integer) to onebrain_loop;
