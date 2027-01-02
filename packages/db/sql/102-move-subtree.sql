-- Web wiring, task 08b (DEV-12104): move_subtree as 101-move.sql made it, with two changes. This
-- file runs after that one and replaces the function; everything 101-move.sql says about it
-- still holds.
--
-- The second is move_settings, below. The first: it locked the folder's rows once. A pass locks the
-- rows its statement saw when it started, and it waits for a writer that holds one of them. A
-- folder that writer made is under the moved folder once the writer commits, but the pass never saw
-- it, so nothing held it: a file written into that new folder while the move ran kept the old path
-- and ancestors (nodes_parent_guard, 102-node-parent-guard.sql, had checked it against a folder
-- that had not moved yet). So the pass now runs again until it finds no more rows than the pass
-- before. Then every row under the folder is held, and whoever adds one must first take a row that
-- is held (the insert's foreign key and nodes_parent_guard take the parent's), so it waits for the
-- move to end and is refused or reads the new place. A row this transaction holds cannot leave the
-- folder, so the same count means the same rows. A second pass over held rows writes nothing. The
-- 5,000 limit is checked again on what the passes found. Safe to run again.

-- The settings of a workspace that name folders by path, capture_folder and global_paths, follow a
-- folder that moved (DEV-34617): each path that is p_from or lies under it, whether a folder is
-- there or not. Without this a rename ended the sharing of sessions and nobody was told. Only
-- move_subtree calls it, in the move's own transaction; a move that touches neither setting does not
-- lock the workspace's row.
create or replace function move_settings(p_workspace uuid, p_from text, p_to text) returns void
language sql volatile set search_path = public, pg_temp as $$
  update workspaces w
     set capture_folder = case when starts_with(w.capture_folder || '/', p_from || '/')
                               then p_to || substr(w.capture_folder, length(p_from) + 1)
                               else w.capture_folder end,
         global_paths = (select array_agg(distinct
                                  case when starts_with(g || '/', p_from || '/')
                                       then p_to || substr(g, length(p_from) + 1) else g end)
                           from unnest(w.global_paths) g)
   where w.id = p_workspace
     and (starts_with(w.capture_folder || '/', p_from || '/')
          or exists (select 1 from unnest(w.global_paths) g
                      where starts_with(g || '/', p_from || '/')))
$$;

revoke execute on function move_settings(uuid, text, text) from public;

create or replace function move_subtree(p_node uuid, p_parent uuid, p_name text) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_limit constant integer := 5000;
  v_node record;
  v_parent record;
  v_path text;
  v_ancestors uuid[];
  v_total integer;
  v_held integer := -1;
  v_live integer;
  v_rules boolean;
begin
  if p_name is null or p_name !~ '^[A-Za-z0-9][A-Za-z0-9._-]*$' then
    raise exception 'not a name' using errcode = 'OB403';
  end if;
  if p_node is null or not can_manage(p_node) then
    raise exception 'moving a folder needs manage on it' using errcode = 'OB403';
  end if;

  select count(*)::int into v_total
    from nodes n
   where n.workspace_id = v_ws and (n.id = p_node or n.ancestors @> array[p_node]);
  if v_total > v_limit then
    return null;
  end if;

  -- Locks the folder and every row under it, in id order, and reads what they carry from the
  -- locked rows: the live count, and whether a live one sets its own access or write policy.
  -- Then again, until a pass finds no more rows than the one before: a row made or moved in
  -- while a pass waited is under the folder now, and nothing was holding it.
  loop
    select count(*)::int, (count(*) filter (where s.deleted_at is null))::int,
           coalesce(bool_or(s.deleted_at is null
                            and (s.access = 'restricted' or s.write_policy in ('review', 'direct'))),
                    false)
      into v_total, v_live, v_rules
      from (select n.deleted_at, n.access::text as access, n.write_policy::text as write_policy
              from nodes n
             where n.workspace_id = v_ws and (n.id = p_node or n.ancestors @> array[p_node])
             order by n.id
               for update) s;
    exit when v_total = v_held;
    if v_total > v_limit then
      return null;
    end if;
    v_held := v_total;
  end loop;

  select n.kind::text as kind, n.name, n.path, n.parent_id, n.ancestors,
         n.visibility::text as visibility, n.owner_principal_id
    into v_node
    from nodes n
   where n.id = p_node and n.workspace_id = v_ws and n.deleted_at is null;
  if not found or v_node.kind = 'file' then
    raise exception 'not a live folder' using errcode = 'OB403';
  end if;

  if p_parent is not distinct from v_node.parent_id then
    -- A rename: the same parent, so the same line of inheritance. Only paths change.
    v_path := left(v_node.path, length(v_node.path) - length(v_node.name)) || p_name;
    if (v_node.visibility = 'private') <> (v_path = 'me' or v_path like 'me/%') then
      raise exception 'a move never crosses me/' using errcode = 'OB403';
    end if;
    update nodes d
       set path = v_path || substr(d.path, length(v_node.path) + 1)
     where d.workspace_id = v_ws and d.ancestors @> array[p_node];
    update nodes n
       set name = p_name, path = v_path, updated_at = now()
     where n.id = p_node and n.workspace_id = v_ws;
    perform move_settings(v_ws, v_node.path, v_path);
    return v_live;
  end if;

  if p_parent is null then
    v_ancestors := '{}'::uuid[];
    v_path := p_name;
  else
    select n.id, n.kind::text as kind, n.path, n.ancestors,
           n.visibility::text as visibility, n.owner_principal_id
      into v_parent
      from nodes n
     where n.id = p_parent and n.workspace_id = v_ws and n.deleted_at is null
       for share;
    if not found or v_parent.kind = 'file'
       or v_parent.id = p_node or p_node = any (v_parent.ancestors)
       or v_parent.visibility <> v_node.visibility
       or (v_node.visibility = 'private'
           and v_parent.owner_principal_id is distinct from v_node.owner_principal_id) then
      raise exception 'not a folder this can move into' using errcode = 'OB403';
    end if;
    v_ancestors := v_parent.ancestors || v_parent.id;
    v_path := v_parent.path || '/' || p_name;
  end if;
  if (v_node.visibility = 'private') <> (v_path = 'me' or v_path like 'me/%') then
    raise exception 'a move never crosses me/' using errcode = 'OB403';
  end if;
  if not coalesce(
       node_access(p_parent) = any (case when v_rules then array['manage']
                                         else array['edit', 'manage'] end), false) then
    raise exception 'moving a folder needs edit where it goes, and manage when it sets its own access or write policy'
      using errcode = 'OB403';
  end if;

  -- Everything under it, deleted rows too: the old path's prefix becomes the new path, and the
  -- ancestors above the folder become the new parent's line.
  update nodes d
     set path = v_path || substr(d.path, length(v_node.path) + 1),
         ancestors = v_ancestors || d.ancestors[array_position(d.ancestors, p_node):]
   where d.workspace_id = v_ws and d.ancestors @> array[p_node];
  update nodes n
     set parent_id = p_parent, name = p_name, path = v_path, ancestors = v_ancestors,
         updated_at = now()
   where n.id = p_node and n.workspace_id = v_ws;
  perform move_settings(v_ws, v_node.path, v_path);
  return v_live;
end $$;

revoke execute on function move_subtree(uuid, uuid, text) from public;
grant execute on function move_subtree(uuid, uuid, text) to onebrain_app;
