-- stems_counted follows the access rules (DEV-33138). Safe to run again.
--
-- 365-recall-stem-counts.sql's stems_counted, word for word, with the one condition chunks_matching
-- has and it had not: a chunk counts when its memory's access_keys are null or the caller holds all
-- of them (373-access-definers.sql). Without it the count held the memories a rule hides and the ones that
-- wait for a decision. Whoever may write into a folder they read could so ask whether a hidden memory
-- there holds a word: 50 memories of their own with it, and one hidden one more took the word past
-- what recall counts as rare, which changed what recall showed them.
--
-- Here and not in 365: that file runs before readable_access_keys() is made (371-access-keys.sql),
-- and Postgres checks the body of an SQL function when it makes it. 365 still makes the function
-- first, as stems_held there needs it, and this file replaces it in the same transaction, so no
-- request meets the one without the condition. A rollback to an image from before this file runs
-- 365 alone, which is the function that image had.
--
-- The condition is on the memory, whose keys its chunks copy in the same transaction (chunks_access_keys
-- and memories_access_chunks, 371-access-keys.sql), so it keeps what chunks_matching keeps. On the
-- chunk it was read for every match, before the row's place was looked at: a chunk's keys are its last
-- column, behind its text and its words, and who reads a tenth of a workspace drops nine matches in
-- ten by their place. That made their count 12% slower, measured at 300,000 memories. The memory is
-- read only for a chunk in a place of theirs, and both branches, the sample and the whole, pass
-- through it. packages/db/test/definer-access.test.ts fails for a definer function that reads memories
-- without the condition.
--
-- The memory's folder is the chunk's own (its copy), which has just passed: only another one is looked
-- up in readable, whose 20,000 folders Postgres would hash a second time for it, 4 ms (DEV-35179). And
-- readable is not materialized: kept as a list first, those cost 2 ms more to write down and read back.
--
-- In the sample a chunk's place is looked up in the caller's set by halves, as a policy does
-- (102-readable-once.sql), and only the count of the whole table hashes the set: a stem ends at 170 of
-- the caller's chunks in the sample, so few are looked up, and a hash of 17,000 folders cost each recall
-- 7 of the 45 ms its stems took (DEV-35179). The whole count may walk every match of a stem for who
-- reads few of them, and there a look by halves is the dearer one.
--
-- Each match's memory is read in the order of ids, with sorting off, which only an index on the id can
-- do: so a stem costs its matches, whatever Postgres has counted in memories by then. As an `exists`
-- Postgres may turn it round, and while its count was an old one it did: from every memory of the
-- workspace it searched the words again, once for each memory and stem. A prompt of 173 stems took 7 s
-- among 782 memories, in place of 0.1. packages/domain/test/search/recall-plan.test.ts holds it.
create or replace function stems_counted(p_stems text[], p_limit integer, p_under text[], p_sample boolean)
returns table (stem text, held integer)
language sql stable security definer set search_path = public, pg_temp
set enable_seqscan = off set enable_sort = off as $$
  with readable as not materialized (select unnest((select readable_node_ids())) as id),
  under as materialized (
    select n.id from nodes n
     where cardinality(p_under) > 0
       and n.workspace_id = (select app_workspace_id())
       and not exists (select 1 from unnest(p_under) as p(path)
                        where not (n.path = p.path or starts_with(n.path, p.path || '/')))
  )
  select s.stem, held.count::integer
    from (select t.stem, ('''' || replace(replace(t.stem, '\', '\\'), '''', '''''') || '''')::tsquery as query
            from unnest(p_stems) as t(stem)) s
   cross join lateral (
     select count(*) as count from (
       select 1 from (
           select a.workspace_id, a.owner_kind, a.owner_id, a.node_id, a.owner_principal_id
             from chunks a where not p_sample and a.search @@ (select s.query)
           union all
           select b.workspace_id, b.owner_kind, b.owner_id, b.node_id, b.owner_principal_id
             from chunks b where p_sample and b.search @@ (select s.query)
              and b.id < '10000000-0000-0000-0000-000000000000') c
        where (c.workspace_id = (select app_workspace_id()) and c.owner_kind = 'memory') is true
          and (case when p_sample
                    then case when (select readable_node_ids())[width_bucket(c.node_id, (select readable_node_ids()))] = c.node_id
                              then true else false end
                    else c.node_id in (select id from readable) end
               or (c.node_id is null and c.owner_principal_id = (select app_acts_as())))
          and (cardinality(p_under) = 0 or c.node_id in (select id from under))
          and (
            select m.id from memories m
             where m.id between c.owner_id and c.owner_id and m.workspace_id = c.workspace_id
               and (m.folder_node_id = c.node_id or m.folder_node_id in (select id from readable)
                    or (m.folder_node_id is null and m.owner_principal_id = (select app_acts_as())))
               and (m.access_keys is null or m.access_keys <@ (select readable_access_keys()))
               and m.status in ('unreviewed', 'accepted')
               and (m.valid_to is null or m.valid_to > now())
             order by m.id limit 1) is not null
        limit p_limit) matches
   ) held
$$;
revoke execute on function stems_counted(text[], integer, text[], boolean) from public;
