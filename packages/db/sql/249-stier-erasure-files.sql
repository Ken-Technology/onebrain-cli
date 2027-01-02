-- Task 49 (erasure-files, D28): the erasure job's writes to file versions, the loop's proposals,
-- node descriptions and skill releases' frontmatter. onebrain_worker reads these tables and writes
-- none of them (47-worker-policies.sql, 103-stage3-tables.sql), so each write is a definer
-- function, like task 48's in 248-stier-erasure.sql, and each first checks that the erasure it
-- names is running in the transaction's workspace (erasure_running, 248). The job deletes
-- file_blobs rows and chunks itself: the worker may (103-stage3-tables.sql,
-- 47-worker-policies.sql). Safe to run again.

-- A file version with the term masked, in place: the body the job encrypted, its keyed hash and
-- its size in UTF-8 bytes. The version number, the author and the time stay.
create or replace function erase_set_version(
  p_erasure uuid, p_id uuid, p_body bytea, p_hash text, p_size integer
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update file_versions v set body_enc = p_body, body_hash = p_hash, size_bytes = p_size
   where v.workspace_id = app_workspace_id() and v.id = p_id;
end $$;
revoke execute on function erase_set_version(uuid, uuid, bytea, text, integer) from public;
grant execute on function erase_set_version(uuid, uuid, bytea, text, integer) to onebrain_worker;

-- A proposal with the term masked, whatever its status. p_edits is null when it has no edits.
create or replace function erase_set_improvement(
  p_erasure uuid, p_id uuid, p_title bytea, p_why bytea, p_new_body bytea, p_edits bytea
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update improvements i
     set title_enc = p_title, why_enc = p_why, new_body_enc = p_new_body, edits_enc = p_edits
   where i.workspace_id = app_workspace_id() and i.id = p_id;
end $$;
revoke execute on function erase_set_improvement(uuid, uuid, bytea, bytea, bytea, bytea) from public;
grant execute on function erase_set_improvement(uuid, uuid, bytea, bytea, bytea, bytea)
  to onebrain_worker;

-- A node's description with the term masked, written only while the row still holds p_old, the
-- ciphertext the job read and masked (task 74): the worker cannot lock node_meta, and a PATCH
-- nodes/meta that commits in between must not be overwritten with the masked old text. Answers
-- whether it wrote; the job reads a row it did not write again. Who changed the row last stays:
-- an erasure is not a person's edit. The three-argument form wrote without that check.
drop function if exists erase_set_description(uuid, uuid, bytea);
create or replace function erase_set_description(
  p_erasure uuid, p_node uuid, p_old bytea, p_description bytea
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update node_meta m set description_enc = p_description
   where m.workspace_id = app_workspace_id() and m.node_id = p_node and m.description_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_description(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_description(uuid, uuid, bytea, bytea) to onebrain_worker;

-- A skill release's frontmatter with the term masked, with the same check as a description's, so
-- the job writes both alike. A release's frontmatter does not change, so the check always holds.
drop function if exists erase_set_frontmatter(uuid, uuid, bytea);
create or replace function erase_set_frontmatter(
  p_erasure uuid, p_id uuid, p_old bytea, p_frontmatter bytea
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update skill_versions s set frontmatter_enc = p_frontmatter
   where s.workspace_id = app_workspace_id() and s.id = p_id and s.frontmatter_enc = p_old;
  return found;
end $$;
revoke execute on function erase_set_frontmatter(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_frontmatter(uuid, uuid, bytea, bytea) to onebrain_worker;
