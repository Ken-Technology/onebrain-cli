-- Which key-encryption keys wrapped the active workspace keys (key_ref is the key's fingerprint).
-- The API and the worker compare it with the key file they loaded, at start and in /healthz, so a
-- wrong key file fails the deploy instead of every content request. A definer function because
-- the app roles see one workspace's key at a time. It returns fingerprints only. Safe to run again.
create or replace function workspace_key_refs() returns setof text
  language sql stable security definer set search_path = public, pg_temp as $$
  select distinct key_ref from workspace_keys where state = 'active'
$$;

revoke execute on function workspace_key_refs() from public;
grant execute on function workspace_key_refs() to onebrain_app, onebrain_worker;
