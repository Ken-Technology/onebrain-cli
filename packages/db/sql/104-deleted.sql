-- Web wiring, Stage 3, task 65 (DEV-11994): the deleted nodes a person may bring back, and the
-- restore.
--
-- deleteNode (packages/domain/src/tree/delete.ts) stamps one deleted_at on a node and on every
-- live row under it. From then on row-level security hides those rows from the API's role, and
-- it stays that way: no policy changes here. These definer functions are the only way a deleted
-- row is read or made live again, and each decides for itself who may.
--
-- A delete root is a deleted node whose parent is live, or that has none. Its batch is the root
-- and the rows under it that carry the same deleted_at: what one delete removed. A row under it
-- with an older stamp was deleted before and stays deleted.
--
-- Who may restore a root: a person, never an agent, who would hold the level deleteNode asks
-- were the node live. access_level (30-access.sql) with its deleted flag false answers that from
-- the row's own fields: edit or manage for a file, manage for a folder or a skill, and under me/
-- the owner alone. Everyone else is answered as if the row did not exist.
--
-- Thirty days: a row deleted before now() - 30 days is never listed and never restored, purged
-- or not. purge_deleted takes only rows deleted before that same moment (DELETED_KEEP_DAYS in
-- packages/domain/src/lifecycle/purge.ts; packages/domain/test/restore-node.test.ts holds the
-- two together). Safe to run again.

-- The delete roots of the current workspace the caller may restore, newest delete first, at
-- most p_limit. p_under keeps the roots at or under that path. (p_before, p_before_id) is the
-- last row of the page before. The candidates are walked newest first and the access rule is
-- asked only until the page is full: for a manager of everything that is one page of calls.
-- A file with no version is never a root: it has no body to bring back.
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
    select count(*)::int into node_count
      from nodes d
     where d.workspace_id = v_ws
       and (d.id = v_row.id or d.ancestors @> array[v_row.id])
       and d.deleted_at = v_row.deleted_at;
    return next;
    v_found := v_found + 1;
    exit when v_found >= v_limit;
  end loop;
end $$;

revoke execute on function deleted_nodes(text, timestamptz, uuid, integer) from public;
grant execute on function deleted_nodes(text, timestamptz, uuid, integer) to onebrain_app;

-- Makes a delete root and its batch live again. Always answers one row: 'restored' with the
-- number of rows and the stamp they carried; 'not_found' for a row that is not there, is not a
-- root the caller may restore, or is past its thirty days; 'path_taken' when a live node the
-- caller can read holds the root's path; 'name_taken' when a live skill holds the name of a
-- skill in the batch. Only 'restored' changes anything.
--
-- Locks: the root's parent, the root and its batch, in one statement, lowest id first, for
-- update. That is the order a folder move (102-move-subtree.sql), a folder delete (holdSubtree
-- in tree/delete.ts) and the purge (below) take the rows they share with this, so none of them
-- can deadlock with it over those rows. Holding the parent makes a delete of the parent wait
-- for this, or be seen by it. After the lock every fact is read again from the locked rows: the
-- purge may have removed the batch (the root is no longer among the rows), another restore may
-- have brought it back, a move may have changed its path, a delete may have taken its parent.
-- The update writes deleted_at alone, so nodes_parent_guard (102-node-parent-guard.sql) has
-- nothing to check; the batch agrees with its parent because move_subtree keeps deleted rows in
-- step with the folder they sit in.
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
                                 and i.status = 'pending'));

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

-- purge_deleted as 100-purge-deleted.sql made it, with one change. This file runs after that
-- one and replaces the function; everything 100-purge-deleted.sql says about it still holds.
--
-- The change: it picked its nodes, locked them and deleted what it had picked. Until this file
-- nothing could make a deleted node live again, so the pick could not go stale. restore_batch
-- (above) can: a restore that began just before a batch's thirtieth day ended holds its rows
-- while a purge that began just after has already picked them. The purge waits for those rows,
-- and now reads them again once it holds them, keeping only the rows that are still deleted
-- before the cutoff. A restore brings back a whole batch whose parent is live, so no row that
-- is kept has a live row under it.
create or replace function purge_deleted(p_workspace uuid, p_before timestamptz, p_limit integer)
returns table (purged_nodes integer, purged_versions integer, purged_memories integer,
              purged_sources integer)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_before timestamptz := least(p_before, now() - interval '30 days');
  v_key_active boolean;
  v_nodes uuid[];
  v_versions uuid[];
  v_memories uuid[];
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  purged_nodes := 0;
  purged_versions := 0;
  purged_memories := 0;
  purged_sources := 0;
  if v_before is null or coalesce(p_limit, 0) < 1 then
    return next;
    return;
  end if;

  -- The batch: the oldest deletes first and, at one delete time, the deepest node first, so a node
  -- comes after every node under it. A node with anything under it that is live or deleted after
  -- the cutoff is never taken: its parent cascade would reach that node.
  select coalesce(array_agg(b.id), '{}'::uuid[]) into v_nodes
    from (select n.id
            from nodes n
           where n.workspace_id = p_workspace and n.deleted_at < v_before
             and not exists (
               select 1 from nodes c
                where c.workspace_id = n.workspace_id and c.ancestors @> array[n.id]
                  and (c.deleted_at is null or c.deleted_at >= v_before))
           order by n.deleted_at, cardinality(n.ancestors) desc, n.id
           limit p_limit) b;
  if cardinality(v_nodes) = 0 then
    return next;
    return;
  end if;

  -- 0. The workspace key's row, before any other lock (above).
  v_key_active := coalesce(lock_workspace_key() = 'active', false);

  -- 1. The nodes, then their proposals: a file before its proposal.
  perform 1 from nodes n
    where n.workspace_id = p_workspace and n.id = any (v_nodes)
    order by n.id
    for update;
  -- A restore (restore_batch, above) that held some of these rows has committed by now, and
  -- they are live again. Only what is still deleted before the cutoff goes.
  select coalesce(array_agg(n.id), '{}'::uuid[]) into v_nodes
    from nodes n
   where n.workspace_id = p_workspace and n.id = any (v_nodes) and n.deleted_at < v_before;
  if cardinality(v_nodes) = 0 then
    return next;
    return;
  end if;
  delete from improvements i where i.workspace_id = p_workspace and i.node_id = any (v_nodes);

  -- 2. The sources in the purged folders: their extraction rows, then the sources, as
  -- delete_source locks them. Deleted after the memories (step 3), so the set null on
  -- memories.source_item_id meets no memory of these folders.
  perform 1 from extractions x
    where x.workspace_id = p_workspace
      and x.source_item_id in (select s.id from source_items s
                                where s.workspace_id = p_workspace
                                  and s.folder_node_id = any (v_nodes))
    order by x.id
    for update;
  perform 1 from source_items s
    where s.workspace_id = p_workspace and s.folder_node_id = any (v_nodes)
    order by s.id
    for update;

  -- 3. The memories in the purged folders, whatever their status, by id. Their chunks first: chunks
  -- has no foreign key to its owner. Quotes and target rows go with each memory.
  select coalesce(array_agg(m.id order by m.id), '{}'::uuid[]) into v_memories
    from memories m
   where m.workspace_id = p_workspace and m.folder_node_id = any (v_nodes);
  perform 1 from memories m
    where m.workspace_id = p_workspace and m.id = any (v_memories)
    order by m.id
    for update;
  delete from chunks c
   where c.workspace_id = p_workspace and c.owner_kind = 'memory' and c.owner_id = any (v_memories);
  -- For the loop's orphan step (above), before the rows go and with delete_source's columns. A
  -- source delete may have listed one already.
  if v_key_active and loop_agent_id() is not null then -- lock 0 above
    insert into loop_orphans (workspace_id, memory_id, on_behalf_of)
    select m.workspace_id, m.id, m.on_behalf_of
      from memories m
     where m.workspace_id = p_workspace and m.id = any (v_memories)
    on conflict (workspace_id, memory_id) do nothing;
  end if;
  delete from memories m where m.workspace_id = p_workspace and m.id = any (v_memories);
  get diagnostics purged_memories = row_count;

  delete from source_items s
   where s.workspace_id = p_workspace and s.folder_node_id = any (v_nodes);
  get diagnostics purged_sources = row_count;

  -- 4. The versions, with the chunks of each file version.
  select coalesce(array_agg(v.id), '{}'::uuid[]) into v_versions
    from file_versions v
   where v.workspace_id = p_workspace and v.node_id = any (v_nodes);
  delete from chunks c
   where c.workspace_id = p_workspace and c.owner_kind = 'file_version'
     and c.owner_id = any (v_versions);
  delete from file_versions v where v.workspace_id = p_workspace and v.id = any (v_versions);
  get diagnostics purged_versions = row_count;
  delete from skill_versions v where v.workspace_id = p_workspace and v.node_id = any (v_nodes);

  -- 5. What else points at the nodes, then the nodes. Any chunk still on one goes by name.
  delete from chunks c where c.workspace_id = p_workspace and c.node_id = any (v_nodes);
  -- A memory that outlives the purge, had a row on a purged node and has none on any other gets a
  -- considered row on its own folder, as a declined new file leaves (decline,
  -- packages/domain/src/loop/propose/new-file.ts). The new-file and new-skill steps take only a
  -- memory with no row (untargetedMemories, packages/domain/src/loop/cluster.ts), so once its rows
  -- went they would draft the file a person deleted, the digest's undo of a new file included,
  -- again from the same memories (task 212). A private memory (no folder) is never in a new file
  -- or skill.
  insert into memory_targets (workspace_id, memory_id, node_id, state, considered_version, score)
  select distinct t.workspace_id, t.memory_id, m.folder_node_id, 'considered', 0, 0
    from memory_targets t
    join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
   where t.workspace_id = p_workspace and t.node_id = any (v_nodes)
     and m.folder_node_id is not null
     and not exists (select 1 from memory_targets o
                      where o.workspace_id = t.workspace_id and o.memory_id = t.memory_id
                        and not (o.node_id = any (v_nodes)))
  on conflict (memory_id, node_id) do nothing;
  delete from memory_targets t where t.workspace_id = p_workspace and t.node_id = any (v_nodes);
  delete from grants g where g.workspace_id = p_workspace and g.node_id = any (v_nodes);
  delete from loop_locks l where l.workspace_id = p_workspace and l.node_id = any (v_nodes);
  delete from nodes n where n.workspace_id = p_workspace and n.id = any (v_nodes);
  get diagnostics purged_nodes = row_count;

  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
     request_id, detail)
  values (
    p_workspace,
    coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
    null,
    'node.purge',
    'workspace',
    p_workspace,
    coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
    jsonb_build_object('nodes', purged_nodes, 'fileVersions', purged_versions,
                       'memories', purged_memories, 'sources', purged_sources,
                       'cutoff', to_char(v_before at time zone 'UTC',
                                         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  return next;
end $$;

revoke execute on function purge_deleted(uuid, timestamptz, integer) from public;
grant execute on function purge_deleted(uuid, timestamptz, integer) to onebrain_worker;
