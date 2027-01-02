-- Task 17 (cloud, DEV-20381): what the erasure job writes for a source whose body is in the
-- transcripts store. The masked body is a new object under a new blob id (an object is never
-- overwritten), so the row moves to it: content_blob, content_bytes and the masked ref. The row
-- must still name p_old, with content_enc empty and its body not removed; one that changed since
-- the job read it raises 40001, the job's page rolls back and the job runs again. A row deleted
-- since the read is left alone. Its extractions still waiting on a model are skipped, as
-- erase_set_source (351-source-body-erasure.sql) does. The worker deletes the old object once
-- the page has committed. Safe to run again.
create or replace function erase_set_source_object(
  p_erasure uuid, p_id uuid, p_old uuid, p_blob uuid, p_bytes integer, p_external_ref text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s
     set content_blob = p_blob, content_bytes = p_bytes, external_ref = p_external_ref
   where s.workspace_id = app_workspace_id() and s.id = p_id and s.content_blob = p_old
     and s.content_enc is null and s.content_removed_at is null;
  if not found then
    if exists (select 1 from source_items s
                where s.workspace_id = app_workspace_id() and s.id = p_id) then
      raise exception 'The source''s body moved since the erasure read it' using errcode = '40001';
    end if;
    return;
  end if;
  update extractions x
     set state = 'skipped', error_kind = 'erased', candidates_enc = null, updated_at = now()
   where x.workspace_id = app_workspace_id() and x.source_item_id = p_id
     and x.state in ('queued', 'submitted');
end $$;
revoke execute on function erase_set_source_object(uuid, uuid, uuid, uuid, integer, text) from public;
grant execute on function erase_set_source_object(uuid, uuid, uuid, uuid, integer, text) to onebrain_worker;
