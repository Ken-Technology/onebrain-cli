-- The readable set and the six policies that look a row up in it, word for word as they were before
-- DEV-35179 sorted the set (102, 342, 345, 371 and 377 of sql/ as they were; chunk_embeddings as 32's
-- loop stated it). readable-deploy.test.ts runs this after the files of sql/, which makes the database
-- an older image's.
create or replace function readable_node_ids_now() returns uuid[]
language sql stable security definer set search_path = public, pg_temp
set enable_nestloop = off as $$
  with me as materialized (select app_workspace_id() as ws, app_acts_as() as who),
  my_role as materialized (
    select m.role::text as role from workspace_members m, me
    where m.workspace_id = me.ws and m.principal_id = me.who
  ),
  granted as materialized (
    select distinct g.node_id from grants g, me
    where g.workspace_id = me.ws
      and ((g.grantee_kind::text = 'principal' and g.grantee_id = me.who)
        or (g.grantee_kind::text = 'group' and g.grantee_id in (
              select gm.group_id from group_members gm where gm.workspace_id = me.ws and gm.principal_id = me.who)))
  ),
  -- The nodes that decide: every other node adds nothing to deleted, restricted or granted.
  marked as materialized (
    select p.id,
           p.deleted_at is not null as deleted,
           coalesce(p.access::text = 'restricted', false) as restricted,  -- a file's own access is null
           p.id in (select node_id from granted) as granted
    from nodes p
    where p.workspace_id = (select ws from me)
      and (p.deleted_at is not null or p.access::text = 'restricted' or p.id in (select node_id from granted))
  ),
  -- Each path of folders with a deciding node on it, and what they decide for all that lies there.
  above as (
    select c.ancestors, bool_or(s.deleted) as deleted, bool_or(s.restricted) as restricted, bool_or(s.granted) as granted
    from (select p.ancestors, unnest(p.ancestors) as x
            from (select distinct n.ancestors from nodes n where n.workspace_id = (select ws from me)) p) c
    join marked s on s.id = c.x
    group by c.ancestors
  )
  select coalesce(array_agg(n.id), '{}'::uuid[])
  from nodes n
  left join above a on a.ancestors = n.ancestors
  where n.workspace_id = (select ws from me)
    and n.deleted_at is null and not coalesce(a.deleted, false)
    and case
      when n.visibility::text = 'private' then n.owner_principal_id is not distinct from (select who from me)  -- under me/: the owner only
      else coalesce(a.granted, false) or n.id in (select node_id from granted)
        or exists (select 1 from my_role where role = 'admin')
        or (not coalesce(a.restricted, false) and n.access::text is distinct from 'restricted'
            and exists (select 1 from my_role))
    end
$$;

create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_kept';
  v_request boolean := coalesce(current_setting('app.readable_per_request', true) = 'on', false);
  v_open boolean;
  v_key text;
  v_ids uuid[];
begin
  if current_setting('app.readable_written', true) = 'on' then
    return readable_node_ids_now();
  end if;
  v_key := app_workspace_id()::text || ' ' || app_acts_as()::text || ' ' ||
    case when v_request then 'request' else pg_current_snapshot()::text end;
  if v_key is null then  -- no workspace or no caller: nothing to keep
    return readable_node_ids_now();
  end if;
  v_open := exists (select 1 from pg_cursors where name = 'readable_node_ids_kept');
  if v_open and current_setting('app.readable_key', true) = v_key then
    fetch first from v_kept into v_ids;
    return v_ids;
  end if;
  if v_open then
    close v_kept;
  end if;
  -- The key names the cursor's set only once the set is in it.
  perform set_config('app.readable_key', '', true);
  open v_kept scroll for select readable_node_ids_now();
  fetch first from v_kept into v_ids;
  perform set_config('app.readable_key', v_key, true);
  return v_ids;
end
$$;

select onebrain_deploy.policy('nodes', 'nodes_app', $ddl$
create policy nodes_app on nodes for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (id in (select unnest((select readable_node_ids())))
         or (created_at >= transaction_timestamp()
             and access_level(id, ancestors, visibility::text, owner_principal_id, access::text, deleted_at is not null) is not null)))
  with check (
    workspace_id = (select app_workspace_id())
    and (visibility::text <> 'private' or owner_principal_id = app_acts_as())
    and case when visibility::text = 'private' and parent_id is null
             then node_access(null::uuid) is not null
             else coalesce(node_access(id), node_access(parent_id)) in ('edit', 'manage') end)
$ddl$);

select onebrain_deploy.policy('memories', 'memories_app', $ddl$
create policy memories_app on memories for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (folder_node_id in (select unnest((select readable_node_ids())))
         or (folder_node_id is null and owner_principal_id = app_acts_as()))
    and case when access_keys is null or access_keys <@ (select readable_access_keys())
             then 0 else 1 end <> 1)
  with check (
    workspace_id = (select app_workspace_id())
    and (case when folder_node_id is null then owner_principal_id = app_acts_as()
              else can_write(folder_node_id) end))
$ddl$);

select onebrain_deploy.policy('chunks', 'chunks_app', $ddl$
create policy chunks_app on chunks for select to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (node_id in (select unnest((select readable_node_ids())))
         or (node_id is null and owner_principal_id = app_acts_as()))
    and case when access_keys is null or access_keys <@ (select readable_access_keys())
             then 0 else 1 end <> 1)
$ddl$);

select onebrain_deploy.policy('chunk_embeddings', 'chunk_embeddings_app', $ddl$
create policy chunk_embeddings_app on chunk_embeddings for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (node_id in (select unnest((select readable_node_ids())))
              or (node_id is null and owner_principal_id = app_acts_as())))
$ddl$);

select onebrain_deploy.policy('memory_counts', 'memory_counts_app', $ddl$
create policy memory_counts_app on memory_counts for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (folder_node_id in (select unnest((select readable_node_ids())))
              or (folder_node_id is null and owner_principal_id = app_acts_as())))
$ddl$);

select onebrain_deploy.policy('source_items', 'source_items_app', $ddl$
create policy source_items_app on source_items for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (folder_node_id in (select unnest((select readable_node_ids())))
         or (folder_node_id is null and owner_principal_id = app_acts_as()))
    and (folder_node_id is null
         or not (select access_rules_active())
         or captured_by = app_acts_as()
         or (kind = 'session' and captured_by = any ((select readable_access_keys())::uuid[]))
         or (kind in ('session', 'upload') and (select access_rules_admin()))))
  with check (
    workspace_id = (select app_workspace_id())
    and (case when folder_node_id is null then owner_principal_id = app_acts_as()
              else can_write(folder_node_id) end))
$ddl$);
