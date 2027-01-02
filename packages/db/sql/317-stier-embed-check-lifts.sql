-- S-tier task 189 (D16): the embed-time forgotten check (retireRestatedSaves,
-- packages/domain/src/loop/forgotten.ts, task 176) for a person's own save, and its cost.
-- Safe to run again.
--
-- 1. loop_lift_forgotten: a person's save in the web app that the embedder gave no vector was
--    checked by its dedupe key alone (checkForgotten, packages/domain/src/memories/
--    forgotten-check.ts), so a forget it restates in other words stood. Once its first vector is
--    stored, the check lifts those forgets, as remember's lift_forgotten (220-stier-forget-sticks.sql)
--    does with the embedder up. The loop's role only reads forgotten_memories (88-loop-forgotten.sql)
--    and acts as the one-brain agent, which lift_forgotten refuses, so this definer function deletes
--    for it, and only for the memory p_memory when that is a person's save in the web app (source
--    tier 1 and a person its author: the trust tiers' rule, tierFor in
--    packages/domain/src/salience/tier.ts), live in the loop's workspace: every row kept for the
--    forgotten memories p_ids in its place by a forget made before it was saved. A later forget is a
--    later decision and stays. Answers how many rows it deleted.
-- 2. forgotten_memories_place_idx: the check first asks whether the memory's place holds any forget
--    at all, and most hold none, so that probe reads this index and nothing else.
-- 3. forgotten_memories_embedding_hnsw_idx: the check's read of the nearest forgets (and the loop
--    merge's, isForgotten) orders by the distance alone under a literal limit, as merge's
--    nearestMemories reads chunk_embeddings (46-vector-index.sql), so Postgres can walk this index
--    with the iterative scan instead of reading every forget of the place.

create or replace function loop_lift_forgotten(p_memory uuid, p_ids uuid[])
returns integer
language sql volatile security definer set search_path = public, pg_temp as $$
  with saved as (
    select m.folder_node_id, m.owner_principal_id, m.created_at
      from memories m
     where m.workspace_id = app_workspace_id() and m.id = p_memory
       and m.source_tier = 1 and m.valid_to is null and m.status in ('unreviewed', 'accepted')
       and exists (select 1 from principals p
                    where p.id = m.author_principal_id and p.kind = 'user')
  ), gone as (
    delete from forgotten_memories f
     using saved s
     where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
       and f.created_at < s.created_at
       and (case when s.folder_node_id is not null then f.folder_node_id = s.folder_node_id
                 else f.folder_node_id is null and f.owner_principal_id = s.owner_principal_id end)
    returning 1
  )
  select count(*)::integer from gone
$$;

revoke execute on function loop_lift_forgotten(uuid, uuid[]) from public;
grant execute on function loop_lift_forgotten(uuid, uuid[]) to onebrain_loop;

select onebrain_deploy.index($ddl$
create index if not exists forgotten_memories_place_idx on forgotten_memories
  (workspace_id, folder_node_id, owner_principal_id)
$ddl$);

select onebrain_deploy.index($ddl$
create index if not exists forgotten_memories_embedding_hnsw_idx on forgotten_memories
  using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64)
$ddl$);
