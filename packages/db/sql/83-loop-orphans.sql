-- Task 31 (loop), changed by tasks 40 and 45 and hardenings 27 and 36: deleting a source. Safe to
-- run again.
--
-- Core keeps every source item: the API role has no delete on source_items (30-access.sql), and
-- only delete_workspace (41-lifecycle.sql) removes them. A person who may write where a session or
-- an upload sits may delete it, through this one function. The delete takes, in the person's own
-- transaction: its quotes (memory_evidence, on delete cascade), its extraction rows with any
-- candidates waiting in them (extractions, on delete cascade), and every orphan: an extracted
-- memory (kind set; one saved through remember has none and is never touched), of any status
-- (live, retired, rejected or past its valid_to: its text came from the source all the same),
-- that held a quote from this source and has no quote left from any other. An orphan's row is
-- deleted, and with it its target rows (a foreign key) and its chunks with their vectors (chunks
-- has no foreign key to its owner, so they are deleted by name). The vector a person's forget kept
-- stays (99-loop-forget-outlives-memory.sql), so a forgotten statement is still not learned again.
-- It holds whether the loop is on or off: nothing here asks. Nothing here reads or returns content.

-- The ids of the orphans a source delete removed, and of the memories the daily purge of a deleted
-- folder removed (purge_deleted, 100-purge-deleted.sql), kept until the loop erased the text of
-- every proposal nobody accepted that cited one (packages/domain/src/loop/tick/orphans.ts). Ids
-- only. Such a proposal is already hidden from every caller when the delete commits
-- (82-evidence-visibility.sql and 98-loop-orphan-visibility.sql): this list is only what the loop
-- still has to overwrite. Only SQL and the loop's step read it, so it is not in
-- packages/db/src/schema.ts, like forgotten_memories (88-loop-forgotten.sql). No foreign key on
-- memory_id: the memory is gone.
create table if not exists loop_orphans (
  workspace_id uuid not null references workspaces (id) on delete cascade,
  memory_id uuid not null,
  -- The owner of a private memory, for the loop.orphan event. No foreign key, like every column
  -- that records who did something.
  on_behalf_of uuid,
  created_at timestamptz not null default now(),
  constraint loop_orphans_pkey primary key (workspace_id, memory_id)
);

select onebrain_deploy.row_security('loop_orphans');

-- 0000's default privileges gave onebrain_app and onebrain_worker all four; neither reads or
-- writes this list. delete_source and purge_deleted write it and clear_loop_orphans empties it, all
-- as the owner, and a key revoke's delete_loop_data (76-loop-lifecycle.sql) empties the
-- workspace's part.
revoke all on loop_orphans from onebrain_app, onebrain_worker, onebrain_loop;
grant select on loop_orphans to onebrain_loop;

select onebrain_deploy.policy('loop_orphans', 'loop_orphans_loop', $ddl$
create policy loop_orphans_loop on loop_orphans for select to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
$ddl$);

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). The API role holds no
-- privilege here, and this policy admits no row.
select onebrain_deploy.policy('loop_orphans', 'loop_orphans_app', $ddl$
create policy loop_orphans_app on loop_orphans for select to onebrain_app
  using (false)
$ddl$);

-- Task 31's function answered an integer. A return type cannot be replaced, so that one is dropped
-- once; from then on the create or replace below is all a migrate runs.
do $$
begin
  if exists (select 1 from pg_proc p
              where p.pronamespace = 'public'::regnamespace and p.proname = 'delete_source'
                and p.prorettype = 'integer'::regtype) then
    drop function delete_source(uuid);
  end if;
end $$;

-- Deletes one session or upload of the current workspace and answers one row: how many quotes and
-- how many orphan memories went with it. No row when the workspace has no such source. A second
-- wall behind deleteSource (packages/domain/src/sources/delete.ts), which reads the row through
-- source_items_app first and answers 404 when the caller cannot see it. This runs as its owner,
-- who bypasses row-level security, so it filters by app_workspace_id() and checks again: OB403 for
-- any other kind, for someone else's private source, and for a folder the caller may not write
-- (can_write).
--
-- Locks, in this order, each kind in one order (by id or by key):
--   1. the workspace key's row, for share (lock_workspace_key, 47-worker-policies.sql), first as
--      withLoop takes it (hardening 27). A revoke's update waits for this delete, and the
--      key-revoke job after it clears what this listed; or this delete waits for the revoke and
--      sees it. The orphans are listed only while the key is active and the workspace has a live
--      one-brain agent (loop_agent_id(), 72-loop-agent.sql), as the purge lists them: the tick
--      serves no other workspace (loop_orphan_workspaces below), so an id listed there would stay
--      forever (hardening 36). The delete itself runs either way.
--   2. the source's extraction rows, then the source. The extract and merge jobs lock their
--      extraction row first and reach the source after it (a quote's foreign key), so a job on
--      this source finishes before the delete, or finds its row gone after it.
--   3. the dedupe lock of every extracted memory with a quote from this source, as every loop
--      write and remember take it before they touch a memory (lockLoopMemories, loop/save.ts): a
--      merge that is adding a quote to one of them finishes first, or waits and then finds the
--      memory gone and saves a new one.
--   4. those memories' rows, for update. Two deletes of the two sources of one memory take turns
--      here, so the second one sees the memory with no quote left.
--   5. each orphan's chunk lock, the one the chunk job holds while it writes a memory's chunks
--      (chunks/index-owner.ts), so no chunk of a deleted memory is written after this.
-- The orphans are picked after 4, in a statement of their own: under read committed it sees every
-- quote committed while this waited.
create or replace function delete_source(p_source uuid)
returns table (quote_count integer, memory_count integer)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_row source_items%rowtype;
  v_cited uuid[];
  v_gone uuid[];
  v_key text;
  v_id uuid;
  v_key_active boolean;
begin
  v_key_active := coalesce(lock_workspace_key() = 'active', false);
  perform 1 from extractions x
    where x.workspace_id = v_ws and x.source_item_id = p_source
    order by x.id
    for update;
  select * into v_row from source_items
   where workspace_id = v_ws and id = p_source
   for update;
  if not found then
    return;
  end if;
  if v_row.kind not in ('session', 'upload') then
    raise exception 'only a session or an upload can be deleted' using errcode = 'OB403';
  end if;
  if v_row.folder_node_id is null then
    if v_row.owner_principal_id is distinct from app_acts_as() then
      raise exception 'only its owner may delete a private source' using errcode = 'OB403';
    end if;
  elsif not can_write(v_row.folder_node_id) then
    raise exception 'deleting a source needs write access to its folder' using errcode = 'OB403';
  end if;

  -- The source is locked: no quote from it can be added from here on.
  select count(*)::integer, coalesce(array_agg(e.memory_id), '{}'::uuid[])
    into quote_count, v_cited
    from memory_evidence e
   where e.workspace_id = v_ws and e.source_item_id = p_source;

  for v_key in
    select distinct m.dedupe_key from memories m
     where m.workspace_id = v_ws and m.id = any (v_cited) and m.kind is not null
     order by 1
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_key, 0));
  end loop;
  perform 1 from memories m
    where m.workspace_id = v_ws and m.id = any (v_cited) and m.kind is not null
    order by m.id
    for update;

  delete from source_items where workspace_id = v_ws and id = p_source;

  -- Whatever the status: a retired, rejected or ended memory holds the source's text too.
  select coalesce(array_agg(m.id order by m.id), '{}'::uuid[]) into v_gone
    from memories m
   where m.workspace_id = v_ws and m.id = any (v_cited) and m.kind is not null
     and not exists (select 1 from memory_evidence e
                      where e.workspace_id = m.workspace_id and e.memory_id = m.id);

  foreach v_id in array v_gone loop
    perform pg_advisory_xact_lock(hashtextextended(v_id::text, 0));
  end loop;
  -- chunk_embeddings goes with its chunk (chunk_embeddings_chunk_fk).
  delete from chunks c
   where c.workspace_id = v_ws and c.owner_kind = 'memory' and c.owner_id = any (v_gone);
  if v_key_active and loop_agent_id() is not null then -- lock 1 above
    insert into loop_orphans (workspace_id, memory_id, on_behalf_of)
    select m.workspace_id, m.id, m.on_behalf_of
      from memories m
     where m.workspace_id = v_ws and m.id = any (v_gone)
    on conflict (workspace_id, memory_id) do nothing;
  end if;
  delete from memories m where m.workspace_id = v_ws and m.id = any (v_gone);

  memory_count := cardinality(v_gone);
  return next;
end $$;

-- The workspaces the tick serves for this one step, with the loop on or off: some orphan still
-- waits there, the key is active and the one-brain agent is alive (withLoop needs both, and only
-- that agent's proposals are the loop's). It crosses workspaces, so it is a definer function that
-- does this one thing, like loop_workspaces() (72-loop-agent.sql). Ids only.
create or replace function loop_orphan_workspaces() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select s.workspace_id
    from loop_settings s
    join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
    join principals p on p.id = s.agent_id and p.kind = 'agent'
                     and p.workspace_id = s.workspace_id and p.deleted_at is null
   where exists (select 1 from loop_orphans o where o.workspace_id = s.workspace_id)
   order by s.workspace_id
$$;

-- Takes the given orphans off the current workspace's list, once the loop erased what cited them,
-- and answers how many it took. The loop role deletes nothing (71-loop-role.sql); this is its one
-- way here, and it reaches no other row.
create or replace function clear_loop_orphans(p_memories uuid[]) returns integer
language sql volatile security definer set search_path = public, pg_temp as $$
  with gone as (
    delete from loop_orphans o
     where o.workspace_id = app_workspace_id() and o.memory_id = any (p_memories)
    returning 1
  )
  select count(*)::integer from gone
$$;

revoke execute on function delete_source(uuid), loop_orphan_workspaces(),
  clear_loop_orphans(uuid[]) from public;
-- The API role, in the person's own transaction. Neither the loop nor the worker deletes a source.
grant execute on function delete_source(uuid) to onebrain_app;
-- The tick, and its step inside withLoop.
grant execute on function loop_orphan_workspaces(), clear_loop_orphans(uuid[]) to onebrain_loop;
