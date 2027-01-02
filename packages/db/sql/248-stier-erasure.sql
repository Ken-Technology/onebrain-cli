-- Task 48 (erasure-core, D28): what the erasure job writes as onebrain_worker. That role reads
-- memories, source_items, memory_evidence and extractions but writes none of them, has no
-- privilege on forgotten_memories and records no audit event (47-worker-policies.sql,
-- 70-loop-tables.sql, 88-loop-forgotten.sql), so each such write is a definer function here, as
-- purge_deleted is (104-deleted.sql). Each one first checks that the erasure it names is running
-- in the transaction's workspace, so none of them is a writer for anything else. The job itself
-- updates erasures.state and .counts (110-stier-tables.sql grants it). Task 49 adds its own
-- writers in 249-stier-erasure-files.sql and calls erasure_running too. Safe to run again.

-- Raises OB403 unless p_erasure is a running erasure of the transaction's workspace.
create or replace function erasure_running(p_erasure uuid) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not exists (
    select 1 from erasures e
     where e.workspace_id = app_workspace_id() and e.id = p_erasure and e.state = 'running'
  ) then
    raise exception 'no running erasure %', p_erasure using errcode = 'OB403';
  end if;
end $$;
revoke execute on function erasure_running(uuid) from public;
grant execute on function erasure_running(uuid) to onebrain_worker;

-- Deletes the memories p_ids that hold the term, whatever their status: their chunks first
-- (chunks.owner_id has no foreign key; embeddings cascade), then every vector a forget kept of
-- them (forgotten_memories has no foreign key since 99-loop-forget-outlives-memory.sql), then the
-- rows (quotes, targets and links cascade). Each is listed for the loop's orphan step first, as
-- purge_deleted lists it. Locks: the workspace key's row, then the chunk job's lock on each
-- memory in id order (chunks/index-owner.ts), so no chunk job writes them again mid-way.
create or replace function erase_memories(p_erasure uuid, p_ids uuid[])
returns table (memory_count integer, chunk_count integer, forgotten_count integer)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_key_active boolean;
begin
  perform erasure_running(p_erasure);
  v_key_active := coalesce(lock_workspace_key() = 'active', false);
  perform pg_advisory_xact_lock(hashtextextended(i::text, 0))
     from unnest(p_ids) as i order by i;
  delete from chunks c
   where c.workspace_id = v_ws and c.owner_kind = 'memory' and c.owner_id = any (p_ids);
  get diagnostics chunk_count = row_count;
  delete from forgotten_memories f where f.workspace_id = v_ws and f.memory_id = any (p_ids);
  get diagnostics forgotten_count = row_count;
  if v_key_active and loop_agent_id() is not null then
    insert into loop_orphans (workspace_id, memory_id, on_behalf_of)
    select m.workspace_id, m.id, m.on_behalf_of
      from memories m
     where m.workspace_id = v_ws and m.id = any (p_ids)
    on conflict (workspace_id, memory_id) do nothing;
  end if;
  delete from memories m where m.workspace_id = v_ws and m.id = any (p_ids);
  get diagnostics memory_count = row_count;
  return next;
end $$;
revoke execute on function erase_memories(uuid, uuid[]) from public;
grant execute on function erase_memories(uuid, uuid[]) to onebrain_worker;

-- A source with the term masked: its content, encrypted by the job, and its plain external ref.
-- Its extractions still waiting on a model (queued, or submitted to a batch) are skipped with
-- error_kind 'erased', so an answer read from the unmasked text finds no waiting row and is
-- dropped. One being applied holds its row (loop/extract.ts), so this waits for it, and the
-- candidates it stored are masked by the next pass.
create or replace function erase_set_source(
  p_erasure uuid, p_id uuid, p_content bytea, p_external_ref text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s set content_enc = p_content, external_ref = p_external_ref
   where s.workspace_id = app_workspace_id() and s.id = p_id;
  update extractions x
     set state = 'skipped', error_kind = 'erased', candidates_enc = null, updated_at = now()
   where x.workspace_id = app_workspace_id() and x.source_item_id = p_id
     and x.state in ('queued', 'submitted');
end $$;
revoke execute on function erase_set_source(uuid, uuid, bytea, text) from public;
grant execute on function erase_set_source(uuid, uuid, bytea, text) to onebrain_worker;

-- A quote with the term masked.
create or replace function erase_set_quote(p_erasure uuid, p_id uuid, p_quote bytea) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update memory_evidence q set quote_enc = p_quote
   where q.workspace_id = app_workspace_id() and q.id = p_id;
end $$;
revoke execute on function erase_set_quote(uuid, uuid, bytea) from public;
grant execute on function erase_set_quote(uuid, uuid, bytea) to onebrain_worker;

-- An extraction's waiting candidates with the term masked. Only while it still holds some.
create or replace function erase_set_candidates(p_erasure uuid, p_id uuid, p_candidates bytea)
returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update extractions x set candidates_enc = p_candidates
   where x.workspace_id = app_workspace_id() and x.id = p_id and x.candidates_enc is not null;
end $$;
revoke execute on function erase_set_candidates(uuid, uuid, bytea) from public;
grant execute on function erase_set_candidates(uuid, uuid, bytea) to onebrain_worker;

-- Ends an erasure that is queued or running: its state, its counts, no term kept, and one
-- erasure.run audit event with the counts, as the last statement. An erasure that has ended
-- already is left as it is, with no second event.
create or replace function finish_erasure(p_erasure uuid, p_state text, p_counts jsonb)
returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
begin
  if p_state not in ('done', 'failed') then
    raise exception 'an erasure ends done or failed' using errcode = '22023';
  end if;
  update erasures e
     set state = p_state, counts = p_counts, term_enc = null, finished_at = now()
   where e.workspace_id = v_ws and e.id = p_erasure and e.state in ('queued', 'running');
  if not found then
    return;
  end if;
  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
     request_id, detail)
  values (
    v_ws,
    coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
    null,
    'erasure.run',
    'erasure',
    p_erasure,
    coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
    p_counts);
end $$;
revoke execute on function finish_erasure(uuid, text, jsonb) from public;
grant execute on function finish_erasure(uuid, text, jsonb) to onebrain_worker;
