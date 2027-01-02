-- Hardening 17: access.change watches ancestors too. Access is decided by a node's stored
-- ancestors (access_level in 30-access.sql reads p_ancestors), not by parent_id, so a plain-SQL
-- change to ancestors alone lifted a file out from under a restricted folder with no event.
-- 92-access-audit.sql watched parent_id only. This file replaces its function with ancestors in
-- the columns kept for a node, and its update trigger on nodes with ancestors in the list. The app
-- writes ancestors only when it inserts a node, so this adds no event to anything the app does.
-- Everything else is as in 92. Safe to run again.

create or replace function audit_access_change() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_before jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_after jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_row jsonb := coalesce(v_after, v_before);
  v_workspace uuid := (v_row ->> 'workspace_id')::uuid;
  v_kind text;
  v_keep text[]; -- null: every column but those in v_drop
  v_drop text[] := '{}';
  v_was text;
  v_is text;
begin
  case tg_table_name
    when 'grants' then v_kind := 'grant';
    when 'groups' then v_kind := 'group';
    when 'group_members' then v_kind := 'group_member';
    when 'workspace_members' then
      v_kind := 'member';
      -- Never the address a member acts on the board with (444-board-people.sql): this log is kept
      -- for good, and the address is a person's own. Whether they have one, and 'changed' once an
      -- approved member has another, so that no change of it goes unrecorded.
      v_was := v_before ->> 'board_github';
      v_is := v_after ->> 'board_github';
      v_before := v_before || jsonb_build_object('board_github', v_was is not null);
      v_after := v_after || jsonb_build_object('board_github',
        case when v_was <> v_is then to_jsonb('changed'::text) else to_jsonb(v_is is not null) end);
    when 'agent_keys' then
      v_kind := 'agent_key';
      -- Never the secret's hash. The last use, the last capture and the guard's times change on
      -- their own.
      v_drop := array['secret_hash', 'last_used_at', 'last_captured_at', 'guard_events'];
    when 'principals' then
      v_kind := 'agent';
      v_keep := array['id', 'owner_kind', 'owner_principal_id', 'deleted_at'];
    when 'nodes' then
      v_kind := 'node';
      v_keep := array['id', 'access', 'write_policy', 'visibility', 'owner_principal_id',
                      'parent_id', 'ancestors'];
  end case;
  if v_keep is not null then
    v_before := (select jsonb_object_agg(e.key, e.value) from jsonb_each(v_before) e
                  where e.key = any (v_keep));
    v_after := (select jsonb_object_agg(e.key, e.value) from jsonb_each(v_after) e
                 where e.key = any (v_keep));
  end if;
  v_before := v_before - v_drop;
  v_after := v_after - v_drop;
  -- An update that changes nothing recorded writes nothing: a key's last use, a flag set to itself.
  if tg_op = 'UPDATE' and v_before = v_after then
    return null;
  end if;
  -- delete_workspace (41-lifecycle.sql) takes the workspace's audit log with it. An event for a
  -- workspace that is gone would break audit_events' foreign key, so there is none.
  if v_workspace is null or not exists (select 1 from workspaces w where w.id = v_workspace) then
    return null;
  end if;
  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
     request_id, detail)
  values (
    v_workspace,
    coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
    nullif(app_acts_as(), app_principal_id()),
    'access.change',
    v_kind,
    (v_row ->> 'id')::uuid,
    coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
    jsonb_build_object('table', tg_table_name::text, 'op', lower(tg_op), 'before', v_before,
                       'after', v_after, 'dbUser', session_user::text));
  return null;
end $$;

-- A trigger runs without its caller holding execute: no role is granted this function.
revoke execute on function audit_access_change() from public;

-- Nodes: who may see or change a node, and where it sits, by parent and by stored ancestors.
select onebrain_deploy.trigger('nodes', 'nodes_access_audit', $ddl$
create constraint trigger nodes_access_audit
  after update of access, write_policy, visibility, owner_principal_id, parent_id, ancestors
  on nodes
  deferrable initially deferred for each row
  execute function audit_access_change()
$ddl$);
