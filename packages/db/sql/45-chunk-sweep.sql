-- Every live owner that has no chunks yet, in every workspace whose key is active: the 15-minute
-- sweep indexes them, so a chunk job that was never sent heals. Ids only. chunks.owner_id has no
-- foreign key, so each match on it also matches workspace_id. Owners written in the last 10
-- minutes are left to the job their own write sent.
create or replace function unchunked_owners()
returns table (workspace_id uuid, owner_kind text, owner_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select n.workspace_id, 'file_version'::text, fv.id
  from nodes n
  join file_versions fv on fv.workspace_id = n.workspace_id and fv.node_id = n.id
    and fv.version = n.current_version
  join workspace_keys k on k.workspace_id = n.workspace_id and k.state = 'active'
  where n.kind = 'file' and n.deleted_at is null and fv.created_at < now() - interval '10 minutes'
    and not exists (select 1 from chunks c where c.workspace_id = fv.workspace_id
                    and c.owner_kind = 'file_version' and c.owner_id = fv.id)
  union all
  select m.workspace_id, 'memory'::text, m.id
  from memories m
  join workspace_keys k on k.workspace_id = m.workspace_id and k.state = 'active'
  where m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
    and m.created_at < now() - interval '10 minutes'
    and not exists (select 1 from chunks c where c.workspace_id = m.workspace_id
                    and c.owner_kind = 'memory' and c.owner_id = m.id)
$$;
revoke execute on function unchunked_owners() from public;
grant execute on function unchunked_owners() to onebrain_worker;
