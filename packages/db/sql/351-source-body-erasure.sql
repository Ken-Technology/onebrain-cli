-- Task 16 (cloud, DEV-20381): erase_set_source of 248-stier-erasure.sql, with the same signature
-- and grants, for a source whose body may be in the transcripts store or removed at its keep time.
-- The erasure job passes the masked bytes for a body it read from content_enc, and null for one
-- it did not (in the store, or removed): null leaves content_enc empty. A row whose body moved
-- between the job's read and this write (the transcripts-move job emptied the column, or a body
-- was removed) no longer matches, and the call raises 40001: the job's page rolls back and the
-- job runs again, so it never writes a masked body next to a moved one or leaves a moved one
-- unmasked. A row deleted since the read is left alone. Safe to run again.
create or replace function erase_set_source(
  p_erasure uuid, p_id uuid, p_content bytea, p_external_ref text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s set content_enc = p_content, external_ref = p_external_ref
   where s.workspace_id = app_workspace_id() and s.id = p_id
     and (p_content is null) = (s.content_enc is null);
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
revoke execute on function erase_set_source(uuid, uuid, bytea, text) from public;
grant execute on function erase_set_source(uuid, uuid, bytea, text) to onebrain_worker;
