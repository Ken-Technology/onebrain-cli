-- Replaced: 99-access-audit-ancestors.sql replaces audit_access_change and the update trigger on nodes below.
--
-- AMEM-104: the database records every access change itself, with before and after, whoever makes
-- it: the API, the worker, the loop, a definer function, or someone at a psql prompt with no app
-- setting at all. The domain's own events (grant.put, member.add, ...) stay as they are: they say
-- what was asked, these say what the database did. Safe to run again.
--
-- One audit_events row per changed row:
--   action 'access.change', resource_kind from the table, resource_id the row's id;
--   detail { table, op, before, after, dbUser }: before is null on insert, after null on delete;
--   actor app.principal_id, else the nil uuid; on_behalf_of app.acts_as when it differs;
--   request_id app.request_id (withPrincipal sets it from the caller), else 'sql'.
-- The chain trigger (03-audit.sql) numbers and hashes the row like any other.
--
-- The triggers are deferred to commit. The chain trigger takes the workspace's audit lock until the
-- transaction ends, and the domain takes it last, in recordAudit. An event written at the row
-- change would take it in the middle of a transaction, and two requests could wait on each other.
-- At commit the app settings are still the transaction's, and old and new are the row at the change.
--
-- before and after come from to_jsonb(row), so a column a later file adds to agent_keys
-- (91-key-pause.sql) is recorded without a change here, unless this file drops it by name.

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
begin
  case tg_table_name
    when 'grants' then v_kind := 'grant';
    when 'groups' then v_kind := 'group';
    when 'group_members' then v_kind := 'group_member';
    when 'workspace_members' then v_kind := 'member';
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
      v_keep := array['id', 'access', 'write_policy', 'visibility', 'owner_principal_id', 'parent_id'];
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

-- Five tables: every insert, update and delete.
do $$
declare
  t text;
begin
  foreach t in array array['grants', 'groups', 'group_members', 'workspace_members', 'agent_keys'] loop
    perform onebrain_deploy.trigger(t, t || '_access_audit', format(
      'create constraint trigger %I after insert or update or delete on %I '
      || 'deferrable initially deferred for each row execute function audit_access_change()',
      t || '_access_audit', t));
  end loop;
end $$;

-- Agents only: who owns one, and whether it is deleted. A person's row has no workspace. An
-- agent's insert is not an access change; its first key is.
select onebrain_deploy.trigger('principals', 'principals_access_audit', $ddl$
create constraint trigger principals_access_audit
  after update of owner_kind, owner_principal_id, deleted_at on principals
  deferrable initially deferred for each row
  when (old.kind = 'agent')
  execute function audit_access_change()
$ddl$);

-- Nodes: who may see or change a node, and where it sits.
select onebrain_deploy.trigger('nodes', 'nodes_access_audit', $ddl$
create constraint trigger nodes_access_audit
  after update of access, write_policy, visibility, owner_principal_id, parent_id on nodes
  deferrable initially deferred for each row
  execute function audit_access_change()
$ddl$);

-- And a new folder with a rule of its own. Every folder is inserted with write_policy 'inherit'
-- (ensureFolder, createFolder), so only 'review' and 'direct' count: a plain folder or a file
-- costs nothing.
select onebrain_deploy.trigger('nodes', 'nodes_access_audit_insert', $ddl$
create constraint trigger nodes_access_audit_insert
  after insert on nodes
  deferrable initially deferred for each row
  when (new.access = 'restricted' or new.write_policy in ('review', 'direct'))
  execute function audit_access_change()
$ddl$);
