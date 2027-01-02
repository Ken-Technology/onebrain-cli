-- DEV-39686: every write of an erasure names what its job read, and answers whether it wrote. A row that
-- holds something else by then is left alone and read again: a proposal the loop emptied, candidates a merge
-- shortened, or the mask of an erasure that runs beside this one would else get the older text back, and two
-- runs of one erasure would count the row twice. These are new forms beside those of 248, 249, 351 and 358,
-- which the release that runs beside this one still calls. Safe to run again.

-- A quote with the term masked.
create or replace function erase_set_quote(p_erasure uuid, p_id uuid, p_old bytea, p_quote bytea)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update memory_evidence q set quote_enc = p_quote
   where q.workspace_id = app_workspace_id() and q.id = p_id and q.quote_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_quote(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_quote(uuid, uuid, bytea, bytea) to onebrain_worker;

-- An extraction's waiting candidates with the term masked. It waits for a merge that holds the row.
create or replace function erase_set_candidates(p_erasure uuid, p_id uuid, p_old bytea, p_candidates bytea)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update extractions x set candidates_enc = p_candidates
   where x.workspace_id = app_workspace_id() and x.id = p_id and x.candidates_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_candidates(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_candidates(uuid, uuid, bytea, bytea) to onebrain_worker;

-- A proposal with the term masked, whatever its status: each column as it was read, then the new value.
create or replace function erase_set_improvement(
  p_erasure uuid, p_id uuid, p_old_title bytea, p_title bytea, p_old_why bytea, p_why bytea,
  p_old_body bytea, p_new_body bytea, p_old_edits bytea, p_edits bytea
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update improvements i
     set title_enc = p_title, why_enc = p_why, new_body_enc = p_new_body, edits_enc = p_edits
   where i.workspace_id = app_workspace_id() and i.id = p_id
     and i.title_enc is not distinct from p_old_title and i.why_enc is not distinct from p_old_why
     and i.new_body_enc is not distinct from p_old_body and i.edits_enc is not distinct from p_old_edits;
  return found;
end $$;
revoke execute on function
  erase_set_improvement(uuid, uuid, bytea, bytea, bytea, bytea, bytea, bytea, bytea, bytea) from public;
grant execute on function
  erase_set_improvement(uuid, uuid, bytea, bytea, bytea, bytea, bytea, bytea, bytea, bytea)
  to onebrain_worker;

-- A file version with the term masked, in place: the body, its keyed hash and its size in UTF-8 bytes.
create or replace function erase_set_version(
  p_erasure uuid, p_id uuid, p_old bytea, p_body bytea, p_hash text, p_size integer
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update file_versions v set body_enc = p_body, body_hash = p_hash, size_bytes = p_size
   where v.workspace_id = app_workspace_id() and v.id = p_id and v.body_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_version(uuid, uuid, bytea, bytea, text, integer) from public;
grant execute on function erase_set_version(uuid, uuid, bytea, bytea, text, integer) to onebrain_worker;

-- A source with the term masked: its body where it is in the column (null where it is not), and its ref.
-- Its extractions still waiting on a model are skipped, as erase_set_source of 351 does.
create or replace function erase_set_source(
  p_erasure uuid, p_id uuid, p_old bytea, p_content bytea, p_old_ref text, p_ref text
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s set content_enc = p_content, external_ref = p_ref
   where s.workspace_id = app_workspace_id() and s.id = p_id
     and s.content_enc is not distinct from p_old and s.external_ref is not distinct from p_old_ref;
  if not found then
    return false;
  end if;
  update extractions x
     set state = 'skipped', error_kind = 'erased', candidates_enc = null, updated_at = now()
   where x.workspace_id = app_workspace_id() and x.source_item_id = p_id
     and x.state in ('queued', 'submitted');
  return true;
end $$;
revoke execute on function erase_set_source(uuid, uuid, bytea, bytea, text, text) from public;
grant execute on function erase_set_source(uuid, uuid, bytea, bytea, text, text) to onebrain_worker;

-- A source's summary with the term masked.
create or replace function erase_set_source_summary(p_erasure uuid, p_id uuid, p_old bytea, p_summary bytea)
returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update source_items s set summary_enc = p_summary
   where s.workspace_id = app_workspace_id() and s.id = p_id and s.summary_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_source_summary(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_source_summary(uuid, uuid, bytea, bytea) to onebrain_worker;
