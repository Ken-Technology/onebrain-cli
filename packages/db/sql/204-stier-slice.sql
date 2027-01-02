-- S-tier memory, task 04 (D1). effective_write_policy (31-review-policy.sql) stays as it is: these
-- files run while the old worker and API still serve, and they call it, so its answer for a folder
-- with no policy stays review until no deployable image calls it (then a later release drops it).
-- The new code calls the two functions below. Safe to run again.

-- The policy of the nearest folder or skill at or above a node (the node itself included) that
-- sets one, review or direct; null when none does up to the root, and for a node that is not in
-- the current workspace. putFile reads it to tell a folder an admin set to direct from the
-- default. A definer function, like effective_write_policy: a folder the caller cannot see still
-- counts, and it returns only the policy word.
create or replace function explicit_write_policy(p_node_id uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.write_policy::text
    from nodes n
    join nodes a on a.workspace_id = n.workspace_id and (a.id = n.id or a.id = any (n.ancestors))
   where n.id = p_node_id and n.workspace_id = app_workspace_id()
     and a.kind::text in ('folder', 'skill') and a.write_policy::text in ('review', 'direct')
   order by length(a.path) desc  -- a deeper path is longer than its ancestor's: nearest first
   limit 1
$$;

revoke execute on function explicit_write_policy(uuid) from public;
grant execute on function explicit_write_policy(uuid) to onebrain_app, onebrain_loop;

-- Whether a write to a node is reviewed (D1): only where a folder or skill above it says review.
-- With no policy up to the root the answer is direct. A node that is not in the current workspace
-- answers review, the safe side, and tells nothing about it.
create or replace function effective_write_policy_v2(p_node_id uuid) returns text
  language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when not exists (select 1 from nodes n
                      where n.id = p_node_id and n.workspace_id = app_workspace_id())
      then 'review'
    else coalesce(explicit_write_policy(p_node_id), 'direct')
  end
$$;

revoke execute on function effective_write_policy_v2(uuid) from public;
grant execute on function effective_write_policy_v2(uuid) to onebrain_app, onebrain_loop;

-- drop_superseded_targets as 99-loop-drop-deleted-targets.sql made it, with one change (S-tier
-- task 04): a deferred proposal, which the gate has not settled yet, keeps its version-0 file as a
-- pending one does. Everything 99 says about it still holds.
create or replace function drop_superseded_targets(p_improvement uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_imp improvements%rowtype;
  v_free boolean;
  v_dropped integer;
begin
  select * into v_imp from improvements
   where id = p_improvement and workspace_id = v_ws and proposed_by = loop_agent_id()
     and status = 'superseded';
  if not found then
    return 0;
  end if;
  select coalesce(n.current_version, 0) = 0 or n.deleted_at is not null into v_free
    from nodes n where n.workspace_id = v_ws and n.id = v_imp.node_id;
  delete from memory_targets t
   where t.workspace_id = v_ws and t.node_id = v_imp.node_id
     and t.memory_id = any (cited_memory_ids(v_imp.citations))
     and (t.improvement_id = p_improvement or t.improvement_id is null)
     and (coalesce(v_free, false) or t.memory_id = any (outdated_evidence(p_improvement)));
  get diagnostics v_dropped = row_count;
  if coalesce(v_free, false) then
    update nodes set deleted_at = now()
     where workspace_id = v_ws and id = v_imp.node_id and deleted_at is null
       and kind = 'file' and coalesce(current_version, 0) = 0
       and not exists (select 1 from improvements i
                        where i.workspace_id = v_ws and i.node_id = v_imp.node_id
                          and i.status in ('pending', 'deferred'));
  end if;
  return v_dropped;
end $$;

revoke execute on function drop_superseded_targets(uuid) from public;
-- The tick only.
grant execute on function drop_superseded_targets(uuid) to onebrain_loop;

-- restore_batch as 104-deleted.sql made it, with one change (S-tier
-- task 04): a deferred proposal, which the gate has not settled yet, keeps its version-0 file as a
-- pending one does. Everything 104 says about it still holds.
create or replace function restore_batch(p_id uuid)
returns table (outcome text, restored integer, was_deleted_at timestamptz)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id();
  v_root record;
  v_level text;
  v_locked uuid[] := '{}'::uuid[];
  v_batch uuid[];
  v_holder uuid;
  v_constraint text;
begin
  outcome := 'not_found';
  restored := 0;
  was_deleted_at := null;
  if p_id is null
     or not exists (select 1 from principals p
                     where p.id = app_principal_id() and p.kind::text = 'user'
                       and p.deleted_at is null) then
    return next;
    return;
  end if;

  -- Twice: before any lock, so a caller who may not restore the row takes none, and again from
  -- the locked rows.
  for v_pass in 1..2 loop
    select n.id, n.kind::text as kind, n.name, n.path, n.parent_id, n.ancestors,
           n.visibility::text as visibility, n.owner_principal_id, n.access::text as access,
           n.deleted_at, n.current_version
      into v_root
      from nodes n
     where n.id = p_id and n.workspace_id = v_ws and n.deleted_at is not null;
    if not found then
      return next;
      return;
    end if;
    -- The clock as it reads at this moment, not at the transaction's start: the second pass
    -- may have waited for its rows past the thirtieth day, and a purge that began after that
    -- day ended may already have taken part of the batch. Before that moment no purge has
    -- picked a row of it, so a pass that holds the rows in time holds all of them.
    if v_root.deleted_at < clock_timestamp() - interval '30 days'
       or (v_root.kind = 'file' and coalesce(v_root.current_version, 0) = 0)
       or (v_root.parent_id is not null
           and not exists (select 1 from nodes p
                            where p.workspace_id = v_ws and p.id = v_root.parent_id
                              and p.deleted_at is null)) then
      return next;
      return;
    end if;
    v_level := access_level(v_root.id, v_root.ancestors, v_root.visibility,
                            v_root.owner_principal_id, v_root.access, false);
    if v_level is null
       or (v_root.kind = 'file' and v_level not in ('edit', 'manage'))
       or (v_root.kind <> 'file' and v_level <> 'manage') then
      return next;
      return;
    end if;
    exit when v_pass = 2;

    select coalesce(array_agg(s.id), '{}'::uuid[]) into v_locked
      from (select n.id
              from nodes n
             where n.workspace_id = v_ws
               and (n.id = v_root.parent_id
                    or ((n.id = p_id or n.ancestors @> array[p_id])
                        and n.deleted_at = v_root.deleted_at))
             order by n.id
               for update) s;
    if not (p_id = any (v_locked)) then
      return next;
      return;
    end if;
  end loop;
  -- Not in the batch: a file with no version and no pending proposal, the empty file the loop
  -- made for a new-file proposal that was superseded while its folder was deleted. The loop
  -- deletes such a file only while it is live (drop_superseded_targets, 99-loop-drop-deleted-
  -- targets.sql), so it stays deleted, hidden, and goes with the purge. The root is never one.
  select coalesce(array_agg(n.id), '{}'::uuid[]) into v_batch
    from nodes n
   where n.workspace_id = v_ws and n.id = any (v_locked) and n.id is distinct from v_root.parent_id
     and not (n.kind::text = 'file' and coalesce(n.current_version, 0) = 0
              and not exists (select 1 from improvements i
                               where i.workspace_id = v_ws and i.node_id = n.id
                                 and i.status in ('pending', 'deferred')));

  select l.id into v_holder
    from nodes l
   where l.workspace_id = v_ws and l.deleted_at is null and l.path = v_root.path
     and l.visibility::text = v_root.visibility
     and (v_root.visibility <> 'private' or l.owner_principal_id = v_root.owner_principal_id)
   limit 1;
  if found then
    -- A holder the caller cannot read is not revealed by a conflict.
    if node_access(v_holder) is not null then
      outcome := 'path_taken';
    end if;
    return next;
    return;
  end if;
  if exists (select 1
               from nodes d
               join nodes l on l.workspace_id = d.workspace_id and l.kind::text = 'skill'
                           and l.deleted_at is null and l.name = d.name
              where d.workspace_id = v_ws and d.id = any (v_batch) and d.kind::text = 'skill') then
    outcome := 'name_taken';
    return next;
    return;
  end if;

  begin
    update nodes n set deleted_at = null
     where n.workspace_id = v_ws and n.id = any (v_batch);
    get diagnostics restored = row_count;
  exception when unique_violation then
    -- A path or a skill name taken between the checks above and the update: a top-level root
    -- has no parent row to hold, and a skill can be made anywhere.
    get stacked diagnostics v_constraint = constraint_name;
    outcome := case when v_constraint = 'nodes_skill_name_unique' then 'name_taken'
                    else 'path_taken' end;
    restored := 0;
    return next;
    return;
  end;
  outcome := 'restored';
  was_deleted_at := v_root.deleted_at;
  return next;
end $$;

revoke execute on function restore_batch(uuid) from public;
grant execute on function restore_batch(uuid) to onebrain_app;

-- deleted_nodes as 107-deleted-count.sql made it, with one change (S-tier
-- task 04): a deferred proposal, which the gate has not settled yet, keeps its version-0 file as a
-- pending one does. Everything 107 says about it still holds.
create or replace function deleted_nodes(p_under text, p_before timestamptz, p_before_id uuid,
                                         p_limit integer)
returns table (id uuid, kind text, name text, path text, visibility text,
               deleted_at timestamptz, deleted_us text, node_count integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id();
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 201);
  v_found integer := 0;
  v_row record;
  v_level text;
begin
  -- An agent restores nothing. Inside a definer function access_level would give an owned
  -- agent its person's level, so the caller's own kind is asked first.
  if not exists (select 1 from principals p
                  where p.id = app_principal_id() and p.kind::text = 'user'
                    and p.deleted_at is null) then
    return;
  end if;
  for v_row in
    select n.id, n.kind::text as kind, n.name, n.path, n.visibility::text as visibility,
           n.deleted_at, n.ancestors, n.owner_principal_id, n.access::text as access
      from nodes n
     where n.workspace_id = v_ws
       and n.deleted_at is not null
       and n.deleted_at >= now() - interval '30 days'
       and (n.kind::text <> 'file' or coalesce(n.current_version, 0) > 0)
       and (n.parent_id is null
            or exists (select 1 from nodes p
                        where p.workspace_id = n.workspace_id and p.id = n.parent_id
                          and p.deleted_at is null))
       and (p_under is null or n.path = p_under or starts_with(n.path, p_under || '/'))
       and (p_before is null or (n.deleted_at, n.id) < (p_before, p_before_id))
     order by n.deleted_at desc, n.id desc
  loop
    v_level := access_level(v_row.id, v_row.ancestors, v_row.visibility,
                            v_row.owner_principal_id, v_row.access, false);
    continue when v_level is null
      or (v_row.kind = 'file' and v_level not in ('edit', 'manage'))
      or (v_row.kind <> 'file' and v_level <> 'manage');
    id := v_row.id;
    kind := v_row.kind;
    name := v_row.name;
    path := v_row.path;
    visibility := v_row.visibility;
    deleted_at := v_row.deleted_at;
    deleted_us := (extract(epoch from v_row.deleted_at) * 1000000)::bigint::text;
    -- What a restore brings back (restore_batch): not an empty file nobody's proposal waits on.
    select count(*)::int into node_count
      from nodes d
     where d.workspace_id = v_ws
       and (d.id = v_row.id or d.ancestors @> array[v_row.id])
       and d.deleted_at = v_row.deleted_at
       and not (d.kind::text = 'file' and coalesce(d.current_version, 0) = 0
                and not exists (select 1 from improvements i
                                 where i.workspace_id = v_ws and i.node_id = d.id
                                   and i.status in ('pending', 'deferred')));
    return next;
    v_found := v_found + 1;
    exit when v_found >= v_limit;
  end loop;
end $$;

revoke execute on function deleted_nodes(text, timestamptz, uuid, integer) from public;
grant execute on function deleted_nodes(text, timestamptz, uuid, integer) to onebrain_app;
