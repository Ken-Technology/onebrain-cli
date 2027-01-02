-- Replaces 48-chunk-sweep.sql's unchunked_owners(), same signature. Two changes:
-- 1. A memory whose folder is deleted is not live: deleting a folder soft-deletes it and every
--    folder under it, and its memories' chunks go (tree/delete.ts queues them), so the sweep must
--    not index them again.
-- 2. At most 500 owners per workspace in one call, still oldest first and at most 5,000 in all:
--    a workspace whose owners keep failing (a remote endpoint that refuses its key) cannot fill
--    every pass and starve the others.
-- Every live owner that has no chunks yet, in every workspace whose key is active. A live owner
-- with a blank body gets one marker chunk when it is indexed (chunks/index-owner.ts), so it is not
-- picked again. Ids only. chunks.owner_id has no foreign key, so each match on it also matches
-- workspace_id. Owners written in the last 10 minutes are left to the job their own write sent.
create or replace function unchunked_owners()
returns table (workspace_id uuid, owner_kind text, owner_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select r.workspace_id, r.owner_kind, r.owner_id
  from (
    select o.workspace_id, o.owner_kind, o.owner_id, o.created_at,
           row_number() over (partition by o.workspace_id order by o.created_at, o.owner_id) as nth
    from (
      select n.workspace_id, 'file_version'::text as owner_kind, fv.id as owner_id, fv.created_at
      from nodes n
      join file_versions fv on fv.workspace_id = n.workspace_id and fv.node_id = n.id
        and fv.version = n.current_version
      join workspace_keys k on k.workspace_id = n.workspace_id and k.state = 'active'
      where n.kind = 'file' and n.deleted_at is null and fv.created_at < now() - interval '10 minutes'
        and not exists (select 1 from chunks c where c.workspace_id = fv.workspace_id
                        and c.owner_kind = 'file_version' and c.owner_id = fv.id)
      union all
      select m.workspace_id, 'memory'::text, m.id, m.created_at
      from memories m
      join workspace_keys k on k.workspace_id = m.workspace_id and k.state = 'active'
      where m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
        and (m.folder_node_id is null or exists (
              select 1 from nodes f where f.workspace_id = m.workspace_id
                and f.id = m.folder_node_id and f.deleted_at is null))
        and m.created_at < now() - interval '10 minutes'
        and not exists (select 1 from chunks c where c.workspace_id = m.workspace_id
                        and c.owner_kind = 'memory' and c.owner_id = m.id)
    ) o
  ) r
  where r.nth <= 500
  order by r.created_at, r.owner_id
  limit 5000
$$;
revoke execute on function unchunked_owners() from public;
grant execute on function unchunked_owners() to onebrain_worker;
