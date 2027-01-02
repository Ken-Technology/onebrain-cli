-- Which workspace an extraction belongs to. The loop role reads tenant tables only with
-- app.workspace_id set, and a batch result names an extraction by its id alone, so
-- prepareExtraction and applyExtraction ask here first. An id in, an id out; null for an unknown id.
create or replace function extraction_workspace(p_extraction uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select workspace_id from extractions where id = p_extraction
$$;
revoke execute on function extraction_workspace(uuid) from public;
grant execute on function extraction_workspace(uuid) to onebrain_loop;
