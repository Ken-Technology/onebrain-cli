-- Which stems of a prompt too many memory chunks hold for recall to look them up (DEV-35179). Safe to
-- run again.
--
-- Recall asked stems_held (365-recall-stem-counts.sql) how many chunks the caller may read hold each stem,
-- and used one thing of the answer: whether that is more than wordsRead (packages/domain/src/search/query.ts).
-- To say "200, so no" it read 200 chunks and the memory of each, five pages a chunk, and what looks the
-- words up then read the same chunks again. This function answers only the question: it names the stems
-- that p_limit or more hold. The numbers themselves are asked of stems_held where they matter, which is
-- when the embedding failed. It names a stem exactly when stems_held says p_limit of it:
-- packages/domain/test/search/recall-stems-over.test.ts holds the two together.
--
-- How it reads less:
--   * "No" needs no memory. The chunks in a place of the caller's, with keys the caller holds, are all
--     that can count: when those are fewer than the number asked for, no memory can change that.
--   * "Yes" is told in 1 chunk of 256 first (chunks_search_fine_idx), in 1 of 16 next and in all of them
--     last. The 256th is a part of the 16th, so a stem that has enough there has enough in the 16th
--     (stems_sampled), which is when stems_held calls it common. Its lists are short, where those of the
--     commonest words in the 16th hold tens of thousands, and it is the same 1 in 256 for every recall: so
--     its pages stay in memory.
--   * Of the memories it looks up the ones that are not live, in an index of those alone
--     (memories_not_live_idx), for all the chunks of a stem together. A memory in the big table is four pages
--     from four places, for each chunk. Everything else that decides is on the chunk: its folder or its
--     owner, and its keys, which are its memory's and change with it in one transaction (346-memory-move.sql,
--     371-access-keys.sql), and it goes with its memory. The policy of chunks goes by the same columns.
-- A stem that stays open after that (many of its memories are no longer live, or a memory has many
-- chunks) is counted by stems_counted (402-recall-stem-counts-keys.sql), as before.
--
-- What it says of others' memories: nothing. The rules are those of stems_counted, and a chunk another
-- rule hides is dropped before it is counted, by its own keys, which are its memory's (371-access-keys.sql).
-- So a hidden memory never makes a stem open, which would take longer. As before, the index gives every
-- chunk that holds a stem, whoever may read it, and the time to drop those grows with their number. No
-- statistics of the whole table decide anything here, and no chance: the same question takes the same way.
--
-- The place is asked by halves in the sorted set for who reads many nodes, and by a hash of it for who
-- reads few: they drop most chunks a list has, and there a look by halves is the dearer one (402). The
-- keys come after the place, inside the case: they are the last column, behind the text and the words.
-- The conditions stand in each of the three branches: outside them Postgres hands on all the columns of a
-- row before it drops it. One branch runs.
--
-- Until the three indexes are there and valid, stems_held answers. No migration makes them: the server's own
-- builder does (deploy/selfhost/onebrain-search-index), from 20,000 vectors on.
--
-- The stems must be distinct, as those of a tsvector are. A folder of p_under the caller may not read is as
-- one that is not there.
create or replace function stems_over(p_stems text[], p_limit integer, p_under text[]) returns text[]
language plpgsql stable security definer set search_path = public, pg_temp
set enable_seqscan = off set enable_sort = off set plan_cache_mode = force_generic_plan as $$
declare
  v_ws uuid := app_workspace_id();
  v_me uuid := app_acts_as();
  v_keys uuid[];
  v_all uuid[];
  v_nodes uuid[];
  v_few boolean;
  v_part integer;
  v_need integer;
  v_take integer;
  v_open text[] := p_stems;
  v_over text[] := '{}';
  v_sure text[];
  v_unsure text[];
begin
  if (select count(*) from pg_index i
       where i.indisvalid
         and i.indexrelid in (to_regclass('public.chunks_search_fine_idx'), to_regclass('public.chunks_search_sample_idx'),
                              to_regclass('public.memories_not_live_idx'))) < 3 then
    return array(select h.stem from stems_held(p_stems, p_limit, p_under) as h where h.held >= p_limit);
  end if;
  v_keys := readable_access_keys();
  v_all := readable_node_ids();
  v_nodes := v_all;
  if cardinality(p_under) > 0 then
    v_nodes := array(
      select n.id from nodes n
       where n.workspace_id = v_ws
         and not exists (select 1 from unnest(p_under) as p(path)
                          where not (n.path = p.path or starts_with(n.path, p.path || '/')))
         and (select v_all)[width_bucket(n.id, (select v_all))] = n.id);
    if cardinality(v_nodes) = 0 then return v_over; end if;
    v_nodes := array(select u.id from unnest(v_nodes) as u(id) order by u.id);
  end if;
  v_few := cardinality(v_nodes) <= 8000;

  foreach v_part in array array[256, 16, 1] loop
    exit when cardinality(v_open) = 0;
    v_need := case when v_part = 1 then p_limit else stems_sampled(p_limit) end;
    v_take := v_need + v_need / 8 + case when v_part = 256 then 1 else 4 end;
    select coalesce(array_agg(s.stem) filter (where c.live >= v_need), '{}'),
           coalesce(array_agg(s.stem) filter (where c.live < v_need), '{}'),
           -- Not all of its chunks were met, or a memory has several of them, which `live` counts once.
           coalesce(array_agg(s.stem) filter (
             where c.live < v_need and f.chunks >= v_need and (f.chunks >= v_take or f.chunks > f.memories)), '{}')
      into v_sure, v_open, v_unsure
      from (select t.stem, ('''' || replace(replace(t.stem, '\', '\\'), '''', '''''') || '''')::tsquery as query
              from unnest(v_open) as t(stem)) s
     cross join lateral (
       select count(*) as chunks, count(distinct m.owner_id) as memories, array_agg(m.owner_id) as ids from (
           select c.owner_id from chunks c
            where v_part = 256 and c.search @@ (select s.query) and c.id < '01000000-0000-0000-0000-000000000000'
              and (c.workspace_id = v_ws and c.owner_kind = 'memory') is true
              and case when case when v_few then c.node_id in (select unnest(v_nodes))
                                 when (select v_nodes)[width_bucket(c.node_id, (select v_nodes))] = c.node_id then true end
                            or (c.node_id is null and cardinality(p_under) = 0 and c.owner_principal_id = v_me)
                       then c.access_keys is null or c.access_keys <@ v_keys else false end
           union all
           select c.owner_id from chunks c
            where v_part = 16 and c.search @@ (select s.query) and c.id < '10000000-0000-0000-0000-000000000000'
              and (c.workspace_id = v_ws and c.owner_kind = 'memory') is true
              and case when case when v_few then c.node_id in (select unnest(v_nodes))
                                 when (select v_nodes)[width_bucket(c.node_id, (select v_nodes))] = c.node_id then true end
                            or (c.node_id is null and cardinality(p_under) = 0 and c.owner_principal_id = v_me)
                       then c.access_keys is null or c.access_keys <@ v_keys else false end
           union all
           select c.owner_id from chunks c
            where v_part = 1 and c.search @@ (select s.query)
              and (c.workspace_id = v_ws and c.owner_kind = 'memory') is true
              and case when case when v_few then c.node_id in (select unnest(v_nodes))
                                 when (select v_nodes)[width_bucket(c.node_id, (select v_nodes))] = c.node_id then true end
                            or (c.node_id is null and cardinality(p_under) = 0 and c.owner_principal_id = v_me)
                       then c.access_keys is null or c.access_keys <@ v_keys else false end
          limit v_take) m) f
     cross join lateral (
       -- offset 0: without it Postgres looks the memories up once for each of the three lists above.
       select case when f.chunks < v_need then 0 else (
         f.memories - (
           select count(*) from memories m
            where m.id = any (f.ids) and (m.status not in ('unreviewed', 'accepted') or m.valid_to is not null)
              and not (m.status in ('unreviewed', 'accepted') and m.valid_to > now()))) end as live
       offset 0) c;
    -- What the 256th leaves open the 16th answers anyway.
    if v_part < 256 and cardinality(v_unsure) > 0 then
      v_sure := v_sure || array(
        select h.stem from stems_counted(v_unsure, v_need, p_under, v_part = 16) as h where h.held >= v_need);
      v_open := array(select o.stem from unnest(v_open) as o(stem) where o.stem <> all (v_sure));
    end if;
    v_over := v_over || v_sure;
  end loop;
  return v_over;
end $$;
revoke execute on function stems_over(text[], integer, text[]) from public;
grant execute on function stems_over(text[], integer, text[]) to onebrain_app;

-- Merges what waits in the lists of the indexes of words into the indexes, and answers how many pages
-- that was. The worker asks for it every minute (words-settle, apps/worker/src/jobs/words-settle.ts).
--
-- An insert into chunks puts its words on a list beside each GIN index, which is cheap, and Postgres
-- merges the list when it has 4 MB or when autovacuum comes, every 2% of a table's rows changed, 80,000
-- of 4 million. Until then every scan of the index reads the whole list, and recall scans once for each
-- stem: with 5,000 new rows, 327 pages, stems_held took 239 ms for 125 stems where it took 100. Without
-- a list (fastupdate = off) each insert would take 0.4 ms longer. A merge takes
-- 23 ms for 100 rows and 110 to 210 ms for 530, as many as a busy minute brings (a save of a file writes all its
-- pieces anew), beside the reads and the writes. So no save meets a full list, whose merge takes it 0.5 s or more.
--
-- A definer: only the owner of an index may ask. It reads no row and tells no word.
create or replace function words_settle() returns bigint
language sql volatile security definer set search_path = public, pg_temp as $$
  select coalesce(sum(gin_clean_pending_list(i.indexrelid)), 0)::bigint
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_am a on a.oid = c.relam
   where i.indrelid = 'public.chunks'::regclass and a.amname = 'gin' and i.indisvalid
$$;
revoke execute on function words_settle() from public, onebrain_app, onebrain_loop;
grant execute on function words_settle() to onebrain_worker;
