-- The reads every page makes, at 20,000 nodes (task 24b, docs/performance.md). Nothing here changes
-- who reads what: the set is the one 30-access.sql defines, computed with less work and less often.
-- Safe to run again.
--
-- 1. readable_node_ids_now() is 30-access.sql's readable_node_ids(), rule for rule, in another
--    shape. The old one unnested every node's ancestors in a subquery of its own for each node,
--    joined all of them back to nodes (96,000 rows for 20,000 nodes) and grouped them again: 325 ms.
--
--    This one goes through nodes once. What a node is under is asked the other way round: of the few
--    folders that decide something, nodes_ancestors_idx gives what lies below them.
--    - v_gone: what is below a deleted node.
--    - v_shut: what is below a restricted one. Only asked for a member who is no admin: a role counts
--      for nothing there, and for an admin it always counts.
--    - v_below: the nodes the caller has a grant on and what is below them. Not asked for an admin.
--
--    So the last query, which looks at every node of the workspace, needs a node's ancestors for nobody,
--    and nodes_readable_idx holds all it reads: it goes through 223 pages of the index in the order of
--    the ids, and to the table only for a page written since the last vacuum. Through the unique index on
--    the same two columns it went there once for each node, 19,152 of its 19,756 buffers at 19,000 nodes,
--    16 of 20 ms. A caller with up to 64 grants had them compared with each node's
--    ancestors there, which the index could hold only with a limit on how deep a folder may lie.
--    Processor time of all of it at 19,000 nodes after a vacuum, before and now: an admin 18.6 and 7.0
--    ms, an editor 39 and 20, an agent with one grant on 972 nodes 25 and 9, an agent whose grants give
--    it all of them 30 and 31. With 2% of the nodes updated since, an admin 28 and 15, with 10% 55 and
--    52: most of that is what waits in the pending list of nodes_ancestors_idx, not this index (without
--    such a list 26 and 14 at 10%).
--    Until DEV-35179's second change it unnested each different path, hashed the parts against those
--    folders and joined the answer back by the whole path. Postgres sorted every node by its path for
--    that, on disk: 127 ms for an agent at 20,000 nodes eight folders deep, where this takes 31, and
--    105 for a person, where this takes 18.
--
--    A database without statistics (a new install, a restore, a test database) changes no plan here.
--    No query joins nodes to anything, and with sequential scans off, the ones for what lies below can
--    use no index but the one on ancestors: they do not name the workspace, which has others. An id of
--    another workspace among them is harmless: the last query gives the caller's own workspace alone.
--    The lists are read with `in (select unnest(...))`, which Postgres hashes whatever their length.
--
--    The ids come sorted, which the policies count on (3. below). Unsorted, rows the caller may read
--    would be missing. A deploy or a rollback replaces this function and those policies in one
--    transaction, but an open request can meet both: one that first asks for its set while the deploy
--    holds nodes waits inside the old function, which ends once the new policies are there and keeps
--    the old set. So a set is kept under names that say its form (2. below), and no function finds one
--    another form's function kept: it computes its own (db/test/readable-deploy.test.ts). Whoever
--    changes what the set looks like gives the cursor and the setting new names in the same change.
--
--    plpgsql: one snapshot for all of it, the caller's, as the function is stable.
--
--    It reads nodes, grants, group_members and workspace_members and nothing else, itself or
--    through a function it calls. That is a rule since 440-readable-until-access-changes.sql: the
--    set is kept until a transaction that wrote one of those four commits, so a change to anything
--    else this read would end no kept set, and a reader whose access it took back would keep it, on
--    every connection, until some later change to access: no time ends a kept set since
--    442-readable-new-nodes.sql. One more table, one more column of nodes or one more setting gets
--    440's trigger and its place in the kept set's name in the same change
--    (db/test/readable-kept.test.ts reads this function's text and fails until it has).
--
--    nodes_closed_idx finds the deleted and the restricted nodes. The deploy builds both indexes, but
--    where nodes has over 100,000 rows it stops and prints the first one that is missing, to run by hand
--    before it (deploy/README.md, "The indexes of the readable set"):
--      create index concurrently if not exists nodes_closed_idx on nodes (workspace_id)
--        where deleted_at is not null or access = 'restricted';
--      create index concurrently if not exists nodes_readable_idx on nodes (workspace_id, id)
--        include (visibility, owner_principal_id, access, deleted_at);
--    A new version of a file changes none of the columns in them, so it writes to neither.
select onebrain_deploy.index($ddl$
create index if not exists nodes_closed_idx on nodes (workspace_id)
  where deleted_at is not null or access = 'restricted'
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists nodes_readable_idx on nodes (workspace_id, id)
  include (visibility, owner_principal_id, access, deleted_at)
$ddl$);

create or replace function readable_node_ids_now() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp
set enable_seqscan = off as $$
declare
  v_ws uuid := app_workspace_id();
  v_who uuid := app_acts_as();
  -- An editor's for an admin's board, as access_level reads it (board_role, 01-settings.sql).
  v_role text := board_role((select m.role from workspace_members m where m.workspace_id = v_ws and m.principal_id = v_who));
  v_deleted uuid[];
  v_restricted uuid[];
  v_granted uuid[];
  v_gone uuid[];
  v_shut uuid[];
  v_below uuid[];
begin
  select coalesce(array_agg(n.id) filter (where n.deleted_at is not null), '{}'),
         coalesce(array_agg(n.id) filter (where n.access = 'restricted'), '{}')
    into v_deleted, v_restricted
    from nodes n
   where n.workspace_id = v_ws and (n.deleted_at is not null or n.access = 'restricted');
  v_gone := array(select b.id from nodes b where b.ancestors && v_deleted);
  if v_role <> 'admin' then
    v_shut := array(select b.id from nodes b where b.ancestors && v_restricted);
  end if;
  if v_role is distinct from 'admin' then
    v_granted := array(
      select g.node_id from grants g
       where g.workspace_id = v_ws
         and (g.grantee_kind = 'principal' and g.grantee_id = v_who
              or g.grantee_kind = 'group' and g.grantee_id in (
                select gm.group_id from group_members gm
                 where gm.workspace_id = v_ws and gm.principal_id = v_who)));
    v_below := v_granted || array(select b.id from nodes b where b.ancestors && v_granted);
  end if;
  return array(
    select n.id from nodes n
     where n.workspace_id = v_ws and n.deleted_at is null
       and n.id not in (select unnest(v_gone))
       and case
         when n.visibility = 'private' then n.owner_principal_id is not distinct from v_who  -- under me/: the owner only
         when v_role = 'admin' then true
         when v_role is not null and n.access is distinct from 'restricted'  -- a file's own access is null
              and n.id not in (select unnest(v_shut)) then true
         else n.id in (select unnest(v_below))
       end
     order by n.id);
end
$$;

-- 2. (Replaced by 255-stier-latency.sql, then by 342-readable-after-write.sql, which keeps the set
--    after the transaction has written too, until it writes nodes, grants or members, then by
--    440-readable-until-access-changes.sql, which keeps it across other transactions' commits until
--    one of them changed nodes, grants or members.)
--    readable_node_ids() computes the set once for each statement instead of once for each table
--    the statement reads (a search reads four protected tables: four computations). A statement's
--    policies all run under one snapshot, and the set depends on nothing but the workspace, the
--    caller and what that snapshot shows. So while this transaction has written nothing, the set
--    computed for (workspace, caller, snapshot) is kept for the next call with the same three.
--    pg_current_snapshot() names the snapshot exactly: any transaction that starts to write or
--    ends changes it, and then the set is computed again. A transaction that has written (it has
--    a transaction id) sees its own rows, which the snapshot does not name, so it always computes.
--
--    Where it is kept: the key in a transaction-local setting, the set in a scroll cursor opened
--    on readable_node_ids_now(). The cursor holds the array as computed, so a later call reads it
--    back for nothing; a setting would hold it as 560,000 characters to parse on every call. Both
--    end with the transaction. Both are undone by a rollback to a savepoint that made them, and
--    the cursor is asked for by name before it is trusted, so a key never outlives its set.
--    The names say sorted: the set before DEV-35179 was not, and was kept as readable_node_ids_kept
--    under app.readable_key.
--    Whoever could put a cursor or a setting of these names in a session could set app.acts_as
--    there: they give no new way in.
create or replace function readable_node_ids() returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_kept refcursor := 'readable_node_ids_sorted';
  v_open boolean;
  v_key text;
  v_ids uuid[];
begin
  if pg_current_xact_id_if_assigned() is not null then
    return readable_node_ids_now();
  end if;
  v_key := app_workspace_id()::text || ' ' || app_acts_as()::text || ' ' || pg_current_snapshot()::text;
  if v_key is null then  -- no workspace or no caller: nothing to keep
    return readable_node_ids_now();
  end if;
  v_open := exists (select 1 from pg_cursors where name = 'readable_node_ids_sorted');
  if v_open and current_setting('app.readable_sorted_key', true) = v_key then
    fetch first from v_kept into v_ids;
    return v_ids;
  end if;
  if v_open then
    close v_kept;
  end if;
  -- The key names the cursor's set only once the set is in it.
  perform set_config('app.readable_sorted_key', '', true);
  open v_kept scroll for select readable_node_ids_now();
  fetch first from v_kept into v_ids;
  perform set_config('app.readable_sorted_key', v_key, true);
  return v_ids;
end
$$;

revoke execute on function readable_node_ids_now(), readable_node_ids() from public;
grant execute on function readable_node_ids() to onebrain_app;

-- 3. How a policy asks whether a node is in the set (DEV-35179). `x in (select unnest((select
--    readable_node_ids())))` has Postgres unpack the set and hash all of it, for every table of every
--    statement and before it looks at the first row: 2.5 to 5 ms at 20,000 nodes, 18 times in one
--    recall, whose statements read some 50 rows each. The set is sorted, so a row can look its node up
--    by halves instead, 0.4 us each: width_bucket says how many ids are at or before it, and the last of
--    those is the node or it is not there. An empty set has no such id, nor has a null node: null, which
--    is no. A statement that reads all of 300,000 rows costs the same either way.
--      case when (select readable_node_ids())[width_bucket(x, (select readable_node_ids()))] = x
--           then true else false end
--    The case says nothing more. It is there for the planner, which takes one for half the rows, as it
--    did the hashed list, so the plans stay; the bare comparison counts as one row in 200. Each `(select
--    readable_node_ids())` runs once in a statement and reads the kept set, 0.2 ms. The tables a recall
--    reads ask this way: nodes, chunks and memories (371), chunk_embeddings (32), memory_counts (345)
--    and source_items (377), and stems_counted (402) for its first count, in a sixteenth of the chunks.
--    That one's whole count and chunks_matching (373) hash the set still: they may go through tens of
--    thousands of matches.
--
--    nodes_app, as 32-access-fast.sql left it, with one more condition on its second branch. That
--    branch exists for a row the statement itself inserts: the set is read from the snapshot, which
--    cannot hold it. It was also asked for every stored row outside the set, one access_level call
--    each (0.4 ms): an agent whose key covers 1,000 of 20,000 nodes paid 19,000 calls on any wide
--    scan, 8 s. A stored row outside the set gets null from access_level too (the two agree, and
--    db/test/access.test.ts holds them to it), so the call can only matter for a row the snapshot
--    does not show, and such a row was created at or after this transaction began: created_at is
--    now(), the transaction's start. Older rows skip the call. The branch can only refuse more
--    than before: a row inserted with a created_at in the past and read back in the same statement
--    is refused, and nothing writes one.
select onebrain_deploy.policy('nodes', 'nodes_app', $ddl$
create policy nodes_app on nodes for all to onebrain_app
  using (
    workspace_id = (select app_workspace_id())
    and (case when (select readable_node_ids())[width_bucket(id, (select readable_node_ids()))] = id
              then true else false end
         or (created_at >= transaction_timestamp()
             and access_level(id, ancestors, visibility::text, owner_principal_id, access::text, deleted_at is not null) is not null)))
  with check (
    workspace_id = (select app_workspace_id())
    and (visibility::text <> 'private' or owner_principal_id = app_acts_as())
    and case when visibility::text = 'private' and parent_id is null
             then node_access(null::uuid) is not null
             else coalesce(node_access(id), node_access(parent_id)) in ('edit', 'manage') end)
$ddl$);

-- 4. One node by its path, without the set. Through nodes_app a single row costs the caller's
--    whole readable set (100 ms at 20,000 nodes), and every read and write starts by finding a
--    node. This reads the row by its path index and asks access_level for that row: the rule the
--    policy applies, for the current workspace only. A node the caller may not read, a deleted
--    one and a path nobody holds all give no row. p_private says which of the two a path names:
--    the caller's own private node (under me/) or the shared one; the two branches match the two
--    partial path indexes.
create or replace function node_at(p_path text, p_private boolean) returns setof nodes
language sql stable security definer set search_path = public, pg_temp as $$
  select n.* from nodes n
   where not p_private
     and n.workspace_id = app_workspace_id() and n.path = p_path
     and n.visibility = 'workspace' and n.deleted_at is null
     and access_level(n.id, n.ancestors, n.visibility::text, n.owner_principal_id, n.access::text, false) is not null
  union all
  select n.* from nodes n
   where p_private
     and n.workspace_id = app_workspace_id() and n.owner_principal_id = app_acts_as() and n.path = p_path
     and n.visibility = 'private' and n.deleted_at is null
     and access_level(n.id, n.ancestors, n.visibility::text, n.owner_principal_id, n.access::text, false) is not null
$$;

-- 5. node_facts (101-node-restricted.sql) with the two fields a listing joined to it through the
--    policies, each join costing the set again: the node's owner and the size of its current
--    version. node_facts answers only for a node the caller may read, and a node's versions are
--    read with the node, so the policies let through exactly the rows joined here.
create or replace function node_details(p_ids uuid[])
returns table (id uuid, level text, restricted boolean, owner_id uuid, size_bytes integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select f.id, f.level, f.restricted, n.owner_principal_id, v.size_bytes
  from node_facts(p_ids) f
  join nodes n on n.id = f.id
  left join file_versions v on v.node_id = n.id and v.version = n.current_version
$$;

revoke execute on function node_at(text, boolean), node_details(uuid[]) from public;
grant execute on function node_at(text, boolean), node_details(uuid[]) to onebrain_app;
