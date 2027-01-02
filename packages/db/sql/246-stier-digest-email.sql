-- The weekly digest email (S-tier D24, task 46). The worker role reads no principals
-- (47-worker-policies.sql), so the job asks this function for the people to mail: the admins of
-- the current workspace (app_workspace_id(), set by withWorkspaceWorker) who are people with an
-- email and not deleted. Granted to onebrain_worker only. Safe to run again.
create or replace function digest_recipients()
returns table (principal_id uuid, email text)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id, p.email
    from workspace_members m
    join principals p on p.id = m.principal_id
   where m.workspace_id = app_workspace_id()
     and m.role = 'admin'
     and p.kind = 'user' and p.deleted_at is null and p.email is not null
   order by p.email
$$;

revoke execute on function digest_recipients() from public;
grant execute on function digest_recipients() to onebrain_worker;
