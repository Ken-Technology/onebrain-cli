-- Hardening task 02 (AMEM-100): the v1 encryption format (packages/domain/src/crypto/aes.ts).
--
-- A blank owner's marker chunk is an encrypted empty string. In v1 that is 31 bytes (V1_OVERHEAD
-- in crypto/aes.ts, BLANK_CHUNK_BYTES in chunks/index-owner.ts): a 3-byte header, the 12-byte
-- nonce and the 16-byte tag. The old format had 28. fill_pending() as in 63-fill-skips.sql, with
-- that one number changed. This file runs after 62 and 63 on every migrate, so this definition is
-- the one that stays. Safe to run again.
create or replace function fill_pending(local_model text)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select k.workspace_id
  from workspace_keys k
  left join embedding_settings s on s.workspace_id = k.workspace_id
  cross join lateral (
    select 1 from chunks c
    where c.workspace_id = k.workspace_id and c.created_at < now() - interval '2 minutes'
      and octet_length(c.text_enc) > 31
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
