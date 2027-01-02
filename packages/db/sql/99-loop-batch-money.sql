-- Loop task 41: the batch job reaches every batch the provider still holds. Safe to run again.
--
-- The batch job used to walk loop_workspaces() (72-loop-agent.sql): the loop on and the key
-- active. A workspace whose loop was switched off kept its submitted batches unpolled, and a
-- revoked one (delete_loop_data, 76-loop-lifecycle.sql, marks its batches failed) left at the
-- provider whatever its batches held. Each function crosses workspaces, so each is a definer
-- function that does this one thing and returns ids, endpoint names and counts, never text.

-- The workspaces the batch job walks: an active key, and the loop on or a batch still at the
-- provider (submitted, or closed with something left there to delete, loop_batches.cleanup).
create or replace function loop_batch_workspaces()
returns table (workspace_id uuid, enabled boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.workspace_id, s.enabled
    from loop_settings s
    join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
   where s.enabled or exists (
     select 1 from loop_batches b
      where b.workspace_id = s.workspace_id and (b.state = 'submitted' or b.cleanup is not null))
   order by s.workspace_id
$$;

-- The batches of revoked workspaces that still hold something at the provider. withLoop refuses
-- such a workspace, so the job reads them here and cancels and deletes them with the server's key.
create or replace function loop_revoked_batches()
returns table (id uuid, provider_batch_id text, endpoint text, cleanup jsonb)
language sql stable security definer set search_path = public, pg_temp as $$
  select b.id, b.provider_batch_id, b.endpoint, b.cleanup
    from loop_batches b
    join workspace_keys k on k.workspace_id = b.workspace_id and k.state = 'revoked'
   where b.cleanup is not null
   order by b.created_at, b.id
$$;

-- After a try at a revoked workspace's batch: the delete tries left, 0 when nothing is left to do
-- (deleted, unreachable, or the last try failed), which empties cleanup. It only ever lowers what
-- is left, and only for a revoked workspace.
create or replace function loop_revoked_batch_left(p_batch uuid, p_left integer)
returns void
language sql security definer set search_path = public, pg_temp as $$
  update loop_batches b
     set cleanup = case
       when coalesce(p_left, 0) <= 0 then null
       else jsonb_set(b.cleanup, '{left}',
                      to_jsonb(least(p_left, coalesce((b.cleanup->>'left')::int, 0))))
     end
   where b.id = p_batch and b.cleanup is not null
     and exists (select 1 from workspace_keys k
                  where k.workspace_id = b.workspace_id and k.state = 'revoked')
$$;

revoke execute on function loop_batch_workspaces(), loop_revoked_batches(),
  loop_revoked_batch_left(uuid, integer) from public;
grant execute on function loop_batch_workspaces(), loop_revoked_batches(),
  loop_revoked_batch_left(uuid, integer) to onebrain_loop;
