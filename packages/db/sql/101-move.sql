-- Web wiring, task 08 (DEV-11994): POST nodes/move for a folder or a skill folder. The folder and
-- every row under it get their new path and ancestors in one transaction, rows that are
-- soft-deleted included: they keep their place in the tree until the purge, and purge_deleted
-- (100-purge-deleted.sql) orders its work by ancestors. The API role cannot see a deleted row, so
-- this is a definer function. A file moves without it (packages/domain/src/tree/move.ts): one row,
-- through row-level security, with nodes_guard_flags (30-access.sql) as its second check.
--
-- Inside a definer function current_user is the owner, so nodes_guard_flags does not fire. This
-- function decides who may ask, by 30-access.sql's own rules: manage on the folder; and, when the
-- parent changes, edit on the new parent, or manage there when the folder or a live folder under
-- it sets its own access or write policy (createFolder's rule for such a folder). A rename asks
-- nothing of the parent. node_access answers manage for the caller's own private node and null
-- for anyone else's, so me/ needs no access rule of its own; a private folder stays under its
-- owner's me/ and a shared one outside it. Anything else raises OB403: the domain refuses first,
-- with the right words, and this is the backstop.
--
-- It answers the number of live nodes moved, the folder included. It answers null, and changes
-- nothing, when the folder with every row under it is more than 5,000 nodes (MOVE_MAX_NODES in
-- move.ts): above that the move is refused. Only someone who manages the folder gets that far.
-- The rows are locked in id order before anything is read from them or changed, then the new
-- parent is locked for share. A rename writes neither parent_id nor ancestors, so the
-- access-audit trigger (99-access-audit-ancestors.sql) records nothing for it; for a move to
-- another parent it writes one access.change event at commit for each row, deleted ones
-- included. Safe to run again.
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
  select (count(*) filter (where s.deleted_at is null))::int,
         coalesce(bool_or(s.deleted_at is null
                          and (s.access = 'restricted' or s.write_policy in ('review', 'direct'))),
                  false)
    into v_live, v_rules
    from (select n.deleted_at, n.access::text as access, n.write_policy::text as write_policy
            from nodes n
           where n.workspace_id = v_ws and (n.id = p_node or n.ancestors @> array[p_node])
           order by n.id
             for update) s;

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
  return v_live;
end $$;

revoke execute on function move_subtree(uuid, uuid, text) from public;
grant execute on function move_subtree(uuid, uuid, text) to onebrain_app;
