-- S-tier task 134 (DEV-16819): no workspace holds an agent's change for a person. The tick settles
-- deferred and pending rows only where the loop is on (loop_workspaces(), 72-loop-agent.sql); the
-- settle job (packages/domain/src/loop/settle-everywhere.ts) settles them where it is off, or was
-- never on. Safe to run again.

-- The workspaces the settle job visits: the key is active, the loop is not on (the tick has the
-- others), and a row is there the settle step decides while the loop is off (settleDeferred with
-- deps.whileOff): open, not the loop's own (those wait for the loop), nobody asked a person
-- (asked_by and shared_by null), and no folder or skill above it set to review
-- (explicit_write_policy, 204-stier-slice.sql, read here without a current workspace). A person's
-- write in a review folder waits for that folder's reviewers, so a workspace that has only such
-- rows is not named. Each one named gets a live one-brain agent and a settings row if it
-- has none, as ensure_loop_agent makes them, with the loop left off and no cap: withLoop acts as
-- that agent, and a workspace that never set a cap may spend nothing (overCap, models/cap.ts). A
-- workspace whose agent name is taken (23505) is passed over. It crosses workspaces, so it is a
-- definer function granted to onebrain_loop only. Ids only.
create or replace function loop_settle_workspaces() returns setof uuid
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
       and exists (
         select 1 from improvements i
          where i.workspace_id = w.id and i.status in ('pending', 'deferred')
            and i.asked_by is null and i.shared_by is null
            and i.proposed_by is distinct from s.agent_id
            and coalesce((
                  select a.write_policy::text
                    from nodes n
                    join nodes a on a.workspace_id = n.workspace_id
                                and (a.id = n.id or a.id = any (n.ancestors))
                   where n.workspace_id = i.workspace_id and n.id = i.node_id
                     and a.kind::text in ('folder', 'skill')
                     and a.write_policy::text in ('review', 'direct')
                   order by length(a.path) desc
                   limit 1), 'direct') <> 'review')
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

revoke execute on function loop_settle_workspaces() from public;
grant execute on function loop_settle_workspaces() to onebrain_loop;
