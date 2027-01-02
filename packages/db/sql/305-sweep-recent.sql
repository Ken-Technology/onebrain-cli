-- DEV-16064: the 15-minute sweep reads the last day, not every memory and chunk.
--
-- unchunked_owners(p_since) is 49-chunk-sweep.sql's unchunked_owners() and fill_pending(
-- local_model, p_since) is 90-envelope-v1.sql's fill_pending(local_model), each bounded to the
-- owners and chunks created after p_since: now() - 1 day for the 15-minute pass, '-infinity' for a
-- full pass (packages/domain/src/chunks/sweep.ts). The full pass runs nightly, and after an erasure
-- or a context backfill that left older owners without chunks or vectors (queueFullSweep). Each is
-- plpgsql with plan_cache_mode = force_custom_plan, so every call is planned with its own p_since:
-- a generic plan does not know a day from everything, and reads every row.
--
-- The functions of 49 and 90 keep their names and now answer a full pass, so a worker of the
-- release before this one still sweeps everything while a deploy runs.
--
-- memories_created_idx gives the 15-minute pass the last day's memories of each workspace as one
-- range, and file_versions_created_idx its file versions; chunks_fill_idx (62-fill-embeddings.sql)
-- already gives it the last day's chunks. memories_created_idx is stated word for word as in
-- 303-memories-created.sql (DEV-16062), which pages memories newest first through it:
-- onebrain_deploy.index skips a name that exists, so whichever file runs first builds it, and both
-- must build the same index. On a large table build each first with the admin connection, then
-- migrate (this folder runs in one transaction, so not concurrently here):
--   create index concurrently if not exists memories_created_idx on memories
--     (workspace_id, created_at desc, id desc);
--   create index concurrently if not exists file_versions_created_idx on file_versions (workspace_id, created_at);
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.

select onebrain_deploy.index($ddl$
create index if not exists memories_created_idx on memories (workspace_id, created_at desc, id desc)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists file_versions_created_idx on file_versions (workspace_id, created_at)
$ddl$);

-- As 49-chunk-sweep.sql: every live owner created after p_since and more than 10 minutes ago that
-- has no chunks yet, in every workspace whose key is active, at most 500 per workspace and 5,000
-- in all, oldest first. Ids only.
create or replace function unchunked_owners(p_since timestamptz)
returns table (workspace_id uuid, owner_kind text, owner_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  return query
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
      where n.kind = 'file' and n.deleted_at is null
        and fv.created_at > p_since and fv.created_at < now() - interval '10 minutes'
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
        and m.created_at > p_since and m.created_at < now() - interval '10 minutes'
        and not exists (select 1 from chunks c where c.workspace_id = m.workspace_id
                        and c.owner_kind = 'memory' and c.owner_id = m.id)
    ) o
  ) r
  where r.nth <= 500
  order by r.created_at, r.owner_id
  limit 5000;
end $$;
revoke execute on function unchunked_owners(timestamptz) from public;
grant execute on function unchunked_owners(timestamptz) to onebrain_worker;

create or replace function unchunked_owners()
returns table (workspace_id uuid, owner_kind text, owner_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from unchunked_owners('-infinity'::timestamptz)
$$;
revoke execute on function unchunked_owners() from public;
grant execute on function unchunked_owners() to onebrain_worker;

-- As 90-envelope-v1.sql: the workspaces with an active key, no re-embed running, and a chunk
-- created after p_since and more than two minutes ago with no row of the workspace's model; 31
-- bytes is a blank owner's marker chunk (BLANK_CHUNK_BYTES), which never gets one. The created_at
-- range is one index condition on chunks_fill_idx, so the 15-minute pass walks a day of chunks,
-- not all of them, when nothing is missing.
create or replace function fill_pending(local_model text, p_since timestamptz)
returns table (workspace_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  return query
  select k.workspace_id
  from workspace_keys k
  left join embedding_settings s on s.workspace_id = k.workspace_id
  cross join lateral (
    select 1 from chunks c
    where c.workspace_id = k.workspace_id
      and c.created_at > p_since and c.created_at < now() - interval '2 minutes'
      and octet_length(c.text_enc) > 31
      and not exists (select 1 from chunk_embeddings e
                      where e.chunk_id = c.id and e.model_id = coalesce(s.model_id, local_model)
                      offset 0)
    order by c.created_at desc, c.id desc
    limit 1
  ) missing
  where k.state = 'active' and not coalesce(s.reindexing, false)
  order by k.workspace_id;
end $$;
revoke execute on function fill_pending(text, timestamptz) from public;
grant execute on function fill_pending(text, timestamptz) to onebrain_worker;

create or replace function fill_pending(local_model text)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select * from fill_pending(local_model, '-infinity'::timestamptz)
$$;
revoke execute on function fill_pending(text) from public;
grant execute on function fill_pending(text) to onebrain_worker;
