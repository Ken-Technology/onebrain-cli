-- Hardening 23: the text of a deleted file is purged 30 days after the delete.
-- Changed by hardening 24: the purged memories are
-- listed in loop_orphans, and by hardening 36: the key's state is read under its lock. Safe to run
-- again.
--
-- deleteNode (packages/domain/src/tree/delete.ts) only sets nodes.deleted_at, on the node and on
-- every node under it. From then on row-level security hides the node, its versions, its proposals
-- and the memories and sources in it from every caller, until a restore within the 30 days brings
-- it back (POST deleted/restore, 104-deleted.sql, which also replaces purge_deleted below).
-- Until now only delete_workspace (41-lifecycle.sql) removed those rows. The daily purge-deleted
-- job (packages/domain/src/lifecycle/purge.ts) calls purge_deleted for each workspace that has
-- nodes deleted before the cutoff, in batches, one transaction a batch.
--
-- What one call removes, for at most p_limit nodes deleted before the cutoff, oldest delete first:
--   - the nodes' proposals (improvements: title_enc, why_enc, new_body_enc, edits_enc);
--   - the sources in the purged folders (source_items.content_enc), whatever their kind: their
--     folder is deleted, so source_items_app shows them to nobody, their owner included (it shows
--     a source with no folder to its owner, and one in a folder to the folder's readers), and the
--     loop no longer reads them (sourceIsLive, packages/domain/src/loop/extract.ts). With each go
--     what delete_source (83-loop-orphans.sql) removes for a source: its extraction rows with their
--     candidates_enc and its quotes (memory_evidence.quote_enc);
--   - every memory whose folder is a purged node, whatever its status (memories.text_enc), with its
--     quotes, its target rows and its chunks with their vectors. A memory in a folder that is not
--     purged is never deleted, even when it was learned from a file or a source that is;
--   - the nodes' file versions (file_versions.body_enc) and skill versions
--     (skill_versions.frontmatter_enc), and the chunks of those versions with their vectors;
--   - the target rows of any memory on a purged file or skill, the nodes' grants and loop locks;
--   - the node rows themselves. No foreign key needs one kept: every key that points at a node is
--     on delete cascade.
-- Left as they are: the audit log (ids only) and the vectors a person's forget kept
-- (forgotten_memories, no foreign key, no text).
--
-- A loop proposal on a live file may cite a memory of a purged folder. It is hidden from the
-- delete on (82-evidence-visibility.sql, 98-loop-orphan-visibility.sql), but its title, why, body
-- and edits hold text drawn from that memory. So each purged memory's id goes into loop_orphans,
-- as delete_source lists what it removes, and the tick's orphan step
-- (packages/domain/src/loop/tick/orphans.ts) erases the text of every loop proposal nobody accepted
-- that cited one, with the loop on or off. Only where the tick serves that step
-- (loop_orphan_workspaces, 83-loop-orphans.sql): an active key and a live one-brain agent. With no
-- agent the loop wrote no proposal, and with the key revoked no text is readable and the step
-- never runs, so an id listed there would only wait forever.
--
-- Every foreign key that points at what this deletes, and what it does. The deletes below go
-- child first, so a cascade only meets rows this call already chose:
--   - nodes_parent_fk (nodes.parent_id), cascade: a batch takes a node only once nothing under it
--     is live or deleted after the cutoff, and in the order of the batch a node comes after every
--     node under it, so a parent's cascade meets only rows of this batch or earlier ones;
--   - file_versions_node_fk, skill_versions_node_fk, grants_node_fk, improvements_node_fk,
--     memories_folder_fk, source_items_folder_fk, chunks_node_fk, chunk_embeddings_node_fk,
--     memory_targets_node_fk, loop_locks_node_fk, all cascade from nodes: deleted by name first,
--     so the node delete finds nothing left but what a writer added after those statements;
--   - extractions_source_item_fk and memory_evidence_source_item_fk, cascade from source_items:
--     a purged source's extraction rows and quotes go with it. A quote from it on a memory in a
--     folder that is not purged goes too: it is text of the purged folder (merging never crosses
--     places, so the loop never writes one);
--   - memory_evidence_memory_fk and memory_targets_memory_fk, cascade from memories;
--   - memories_source_item_fk and memories_supersedes_fk, set null on the id column alone: a
--     memory outside the purged folders that named a purged source or memory keeps its row and
--     loses that id;
--   - memory_targets_improvement_fk, set null (improvement_id): a target row that named a purged
--     proposal keeps its row;
--   - chunk_embeddings_chunk_fk, cascade from chunks: a chunk's vectors go with it.
-- chunks.owner_id has no foreign key, so the chunks of a purged version or memory are deleted by
-- name. Deleting grants fires their access.change events (92-access-audit.sql) at commit.
--
-- Locks, in the product's order (docs/architecture.md, "After a proposal is made"): first the
-- workspace key's row, for share (lock_workspace_key, 47-worker-policies.sql), as delete_source and
-- withLoop take it first (hardening 36). A revoke's update waits for the batch, and the key-revoke
-- job after it clears what the batch listed; or the batch waits for the revoke, sees it and lists
-- nothing. Read without the lock, a revoke that committed while a batch ran could have its job
-- clear loop_orphans before the batch listed its ids, and those ids waited forever. Every other
-- holder of this row shares it. A revoke updates it first, then takes only the audit log's lock
-- (03-audit.sql), which a batch takes last: so this lock waits only for a revoke, and before the
-- batch holds anything. Then the batch's nodes, by id, for update, then their proposals (a file
-- before its proposal), then the sources' extraction rows and the sources, each by id, as
-- delete_source takes them, then the memories, by id. The product cannot reach a deleted node, so
-- its writers do not meet these rows. The loop's
-- reader by folder (packages/domain/src/loop/) skips deleted folders, and each batch is one
-- transaction, so no reader sees a folder half purged. The chunk job that writes a chunk into a
-- purged node while this runs holds a key share on the node until it commits, so the node's
-- delete waits for it and its cascade takes that chunk; one that commits after finds the node gone
-- and its insert fails on chunks_node_fk.
--
-- Nothing here decrypts or returns content, so a workspace whose key is revoked is purged too.

-- The workspaces that hold a node deleted before p_before. Crosses workspaces, so a definer
-- function that does this one thing, like loop_orphan_workspaces (83-loop-orphans.sql). Ids only.
create or replace function purge_deleted_workspaces(p_before timestamptz) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct n.workspace_id
    from nodes n
   where n.deleted_at is not null and n.deleted_at < p_before
   order by 1
$$;

-- Purges at most p_limit nodes of the current workspace deleted before p_before, oldest delete
-- first, with what hangs off them (above), and answers one row of counts. The cutoff is never later
-- than 30 days before the database's own clock (DELETED_KEEP_DAYS in
-- packages/domain/src/lifecycle/purge.ts; a test holds the two together), so a stray call cannot
-- purge a delete that may still be undone. Records one node.purge audit event, counts only, as its
-- last statement when it removed anything: the worker's role writes no audit event itself
-- (47-worker-policies.sql), so this definer writes it, with no person as actor (the nil uuid, as an
-- access.change with no app setting has) and the transaction's app.request_id. Checks the
-- workspace as delete_loop_data (76-loop-lifecycle.sql) does: only the transaction's own.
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

revoke execute on function purge_deleted_workspaces(timestamptz),
  purge_deleted(uuid, timestamptz, integer) from public;
-- The purge-deleted job, as onebrain_worker: the list outside any workspace, the purge inside
-- withWorkspaceWorker.
grant execute on function purge_deleted_workspaces(timestamptz),
  purge_deleted(uuid, timestamptz, integer) to onebrain_worker;
