-- Task 09 (cloud, DEV-20381): revoking a workspace key also clears its recovery copy
-- (workspace_keys.recovery_wrapped_key, packages/domain/src/crypto/recovery.ts), so a revoked
-- workspace opens neither with the key store nor with the offline recovery key, and later backups
-- hold no copy of either. Replaces revoke_workspace_key of 41-lifecycle.sql: the same body with one
-- column more. request_workspace_delete (41-lifecycle.sql) calls it, so a workspace delete clears
-- the copy too. Safe to run again.
create or replace function revoke_workspace_key(p_workspace uuid) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspace_keys
     set state = 'revoked', wrapped_key = '\x'::bytea, recovery_wrapped_key = null
   where workspace_id = p_workspace;
end $$;

revoke execute on function revoke_workspace_key(uuid) from public;
grant execute on function revoke_workspace_key(uuid) to onebrain_app;
