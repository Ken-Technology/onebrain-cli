-- Task 37: chunks first, vectors after. A bulk chunk job (an import, a rebuild, the sweep) writes
-- chunks only, and an ordinary one whose embedder fails keeps its chunks; the sweep's fill pass
-- (packages/domain/src/embeddings/reembed.ts) then embeds every chunk that has no row of its
-- workspace's model, newest first.
--
-- The fill's finder walks a workspace's chunks newest first and probes chunk_embeddings_unique
-- (chunk_id, model_id) for each: this index gives it that order with no sort, and its keyset cursor
-- (created_at, id) a place to start from. chunks_workspace_idx alone would read and sort every
-- chunk of the workspace for each batch of 64. The first build holds a SHARE lock on chunks (chunk
-- jobs wait, search reads on); on a large table, build it first with the admin connection:
--   create index concurrently if not exists chunks_fill_idx on chunks (workspace_id, created_at, id);
select onebrain_deploy.index($ddl$
create index if not exists chunks_fill_idx on chunks (workspace_id, created_at, id)
$ddl$);

-- Workspaces with an active key, no re-embed running (reembed_pending() has those), and at least
-- one chunk without a row of the workspace's model: the setting's, or `local_model` (the worker's
-- own, 'fake' or the local model's id) with no setting. 28 bytes is a blank owner's marker chunk
-- (BLANK_CHUNK_BYTES in chunks/index-owner.ts), which never gets a row. Ids only. Looks newest
-- first, where a fill's work usually is, and stops at the first chunk it finds; `offset 0` keeps
-- the not exists one lookup per chunk in chunk_embeddings_unique rather than an anti join that may
-- read every row of the workspace first.
create or replace function fill_pending(local_model text)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select k.workspace_id
  from workspace_keys k
  left join embedding_settings s on s.workspace_id = k.workspace_id
  cross join lateral (
    select 1 from chunks c
    where c.workspace_id = k.workspace_id and octet_length(c.text_enc) > 28
      and not exists (select 1 from chunk_embeddings e
                      where e.chunk_id = c.id and e.model_id = coalesce(s.model_id, local_model)
                      offset 0)
    order by c.created_at desc, c.id desc
    limit 1
  ) missing
  where k.state = 'active' and not coalesce(s.reindexing, false)
  order by k.workspace_id
$$;
revoke execute on function fill_pending(text) from public;
grant execute on function fill_pending(text) to onebrain_worker;
