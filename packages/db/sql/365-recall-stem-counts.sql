-- How many memory chunks the caller may read hold each stem, counted no further than p_limit
-- (DEV-32630). Safe to run again.
--
-- Recall asks for every stem of the prompt, up to one past 2,000, fewer for a long prompt
-- (packages/domain/src/search/query.ts, fullTextShared and wordsRead), for two things:
--   * Which stems it looks up. chunks_matching (304-search-words-ranked.sql) reads and ranks every
--     match, about 4 us each, so recall leaves out a stem that more than 2,000 chunks the caller may
--     read hold. That count is the caller's alone, so what one person is shown never turns on what
--     only others may read, on another workspace's words or on when ANALYZE last ran.
--   * Which stems are rare. When the embedding fails, recall shows only a memory that shares two of
--     the prompt's rare stems (packages/domain/src/salience/recall.ts), and rare means at most 50
--     such chunks. The words half reads the best 500 matches: with fewer it has read them all and
--     its own counts are exact; with more, 30 common words of a long prompt share those 500 places,
--     and each looks rare there. This count says which are.
--
-- The caller cannot count them itself: `@@` is not leakproof, so under a policy Postgres reads every
-- chunk of the workspace instead of the GIN index. stems_counted reads what chunks_matching reads:
-- the caller's workspace, and only chunks and memories the caller may read, live ones, under all of
-- p_under (a key's path prefix, the folder asked for). So the number never says that something is
-- hidden. It leaves out the filters that are no matter of access (a scope, a time range, memory
-- kinds): those only make a stem look more common, and recall quieter.
--
-- It ranks nothing and stops at p_limit, so a stem costs its bitmap and at most p_limit rows the caller
-- may read, with the others it meets on the way: ten times as many for who may read a tenth. Only a
-- bitmap of an index of words serves it: with a sequential scan, the planner expects the limit to be
-- met early and may read the whole table for a stem few chunks hold. A memory is looked up by its
-- id, an index scan. The workspace and the kind are written so no index takes them (`is true`):
-- chunks_workspace_id_unique and chunks_owner_unique lead with them, and the stem is a value the
-- plan does not know, so a planner that priced the workspace's bitmap under the stem's read every
-- chunk of the workspace for a stem one chunk holds. On a test table it did.
--
-- With p_sample it counts only the sixteenth of the chunks in chunks_search_sample_idx, which must be
-- there (stems_sample_ready). Two branches, of which one runs, so the access rules stand here once.
--
-- 402-recall-stem-counts-keys.sql replaces it in the same run, with the access keys of the chunk
-- (371-access-keys.sql, which this file runs before): the function below counts a memory a rule hides.
drop function if exists stems_counted_part(text[], integer, text[]);
drop function if exists stems_counted(text[], integer, text[]);
create or replace function stems_counted(p_stems text[], p_limit integer, p_under text[], p_sample boolean)
returns table (stem text, held integer)
language sql stable security definer set search_path = public, pg_temp
set enable_seqscan = off as $$
  with readable as materialized (select unnest((select readable_node_ids())) as id),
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
          and (c.node_id in (select id from readable)
               or (c.node_id is null and c.owner_principal_id = (select app_acts_as())))
          and (cardinality(p_under) = 0 or c.node_id in (select id from under))
          and exists (
            select 1 from memories m
             where m.id = c.owner_id and m.workspace_id = c.workspace_id
               and (m.folder_node_id in (select id from readable)
                    or (m.folder_node_id is null and m.owner_principal_id = (select app_acts_as())))
               and m.status in ('unreviewed', 'accepted')
               and (m.valid_to is null or m.valid_to > now()))
        limit p_limit) matches
   ) held
$$;
revoke execute on function stems_counted(text[], integer, text[], boolean) from public;

-- How many chunks of the sample say that p_limit or more hold a stem: their share of p_limit and four
-- standard deviations, so a stem that fewer hold is as good as never taken for a common one. One that
-- falls short is counted in full.
create or replace function stems_sampled(p_limit integer) returns integer
language sql immutable parallel safe set search_path = public, pg_temp
as $$ select ceil(p_limit / 16.0 + 4 * sqrt(p_limit / 16.0))::integer $$;
revoke execute on function stems_sampled(integer) from public;
grant execute on function stems_sampled(integer) to onebrain_app;

-- Whether the sample's index is there and valid, which a concurrent build makes it at its very end.
-- No migration makes it: on a big table that takes a build beside the live traffic, so the server's own
-- builder does (deploy/selfhost/onebrain-search-index), as it makes the lists search walks. Until then
-- every stem is counted in full, as before there was a sample.
create or replace function stems_sample_ready() returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select i.indisvalid from pg_index i
                    where i.indexrelid = to_regclass('public.chunks_search_sample_idx')), false)
$$;
revoke execute on function stems_sample_ready() from public;
grant execute on function stems_sample_ready() to onebrain_app;

-- Which of these stems p_most or more of the sample's chunks that the caller may read hold for certain,
-- told from a part of a long list (DEV-35179). It names a stem or says nothing of it, never that it is rare.
--
-- To count a stem to p_most, stems_counted has Postgres note every chunk of the sample that holds it, then
-- reads them until p_most are the caller's: for a prompt of 40 stems 27 of 2,900 on average, of 40,000 for
-- the most common words. So a prompt of 40 stems paid for the length of 40 lists: 108 ms for the count at
-- 2 million memories, where one of 5 took 55. gin_fuzzy_search_limit makes the index give about so many
-- entries of a longer list, taken at random. A part holds no more of the caller's chunks than the whole, so
-- a stem that reaches p_most in the part does in the sample: stems_held would have said the same of it,
-- only later.
-- Which entries come is chance. How often a run names a stem hangs on the caller's share of the memories that
-- hold it, everybody's counted, other workspaces' too. That shows in time only: a stem named here by one run
-- and not by the next gets the same number both times.
--
-- What it asks for is four times what it needs, by the share of all folders and files the caller may read.
-- A guess, and it need be no more: too small a part names less, too large a one takes longer.
--
-- It looks only at stems that stems_common names, by ANALYZE's statistics of the whole table, whose lists
-- are worth cutting. Every other stem is counted as before it, read for read: so a word few memories hold
-- takes no longer to ask for than it did, whoever they belong to. On a table never analyzed it names none.
-- Up to four stems it leaves alone: they cost little, and wordsRead (query.ts) shares nothing among them.
--
-- The setting holds for every scan of such an index until the function ends, which puts it back. One that
-- works out what the caller may read must never meet it: a set with holes in it would be kept for the
-- recalls after this one (442-readable-new-nodes.sql). So the caller, their keys and their nodes are read
-- before it is set, and the statement under it calls no function that reads a table.
--
-- The access rules are those of stems_counted (402-recall-stem-counts-keys.sql), or stricter: a memory
-- counts here only in its chunk's own folder. It runs as its caller, which is stems_held alone.
create or replace function stems_surely_common(p_stems text[], p_most integer, p_under text[])
returns setof text
language plpgsql stable set search_path = public, pg_temp
set enable_seqscan = off set enable_sort = off set gin_fuzzy_search_limit = 0 as $$
declare
  v_ws uuid;
  v_me uuid;
  v_keys uuid[];
  v_nodes uuid[];
  v_folder uuid;
  v_part integer;
  v_long text[];
begin
  if cardinality(p_stems) <= 4 then return; end if;
  v_ws := app_workspace_id();
  v_me := app_acts_as();
  v_keys := readable_access_keys();
  v_nodes := readable_node_ids();
  -- Under a folder: from the first one and what is in it (nodes_ancestors_idx), 4 ms for 3,200 of 40,000
  -- nodes where a look at every path took 40, which a prompt of 5 to 20 stems never won back. A folder the
  -- caller may not read is as one that is not there: no stem is named, and each is counted as before. So
  -- is a private one, which that index of paths leaves out. The sort is outside, or enable_sort = off
  -- would walk all nodes by id.
  if cardinality(p_under) > 0 then
    v_folder := (select f.id from nodes f
                  where f.workspace_id = v_ws and f.path = p_under[1] and f.visibility = 'workspace'
                    and f.deleted_at is null and f.id = any (v_nodes));
    if v_folder is null then return; end if;
    v_nodes := array(
      select u.id from unnest(array(
        select n.id from nodes n
         where n.workspace_id = v_ws and (n.id = v_folder or n.ancestors @> array[v_folder])
           and (select v_nodes)[width_bucket(n.id, (select v_nodes))] = n.id
           and not exists (select 1 from unnest(p_under) as p(path)
                            where not (n.path = p.path or starts_with(n.path, p.path || '/'))))) as u(id)
       order by u.id);
  end if;
  -- A list is worth cutting from twice the part on, sixteen times that in the whole table: the most this
  -- may be keeps that number an integer.
  v_part := least(60000000, 4 * p_most * greatest(1, (
    select c.reltuples from pg_class c where c.oid = 'public.nodes'::regclass)
    / greatest(cardinality(v_nodes), 1)));
  v_long := stems_common(p_stems, 16 * 2 * v_part);
  if cardinality(v_long) = 0 then return; end if;
  perform set_config('gin_fuzzy_search_limit', v_part::text, true);
  return query
    select s.stem
      from (select t.stem, ('''' || replace(replace(t.stem, '\', '\\'), '''', '''''') || '''')::tsquery as query
              from unnest(v_long) as t(stem)) s
     cross join lateral (
       select count(*) as count from (
         select 1 from chunks c
          where c.search @@ (select s.query) and c.id < '10000000-0000-0000-0000-000000000000'
            and (c.workspace_id = v_ws and c.owner_kind = 'memory') is true
            and (case when (select v_nodes)[width_bucket(c.node_id, (select v_nodes))] = c.node_id
                      then true else false end
                 or (c.node_id is null and cardinality(p_under) = 0 and c.owner_principal_id = v_me))
            and (
              select m.id from memories m
               where m.id between c.owner_id and c.owner_id and m.workspace_id = c.workspace_id
                 and (m.folder_node_id = c.node_id
                      or (m.folder_node_id is null and c.node_id is null and m.owner_principal_id = v_me))
                 and (m.access_keys is null or m.access_keys <@ v_keys)
                 and m.status in ('unreviewed', 'accepted')
                 and (m.valid_to is null or m.valid_to > now())
               order by m.id limit 1) is not null
          limit p_most) matches) held
     where held.count >= p_most;
end $$;
revoke execute on function stems_surely_common(text[], integer, text[]) from public;

-- What recall calls. Most stems of a prompt are common ones, and to count 2,001 the caller may read, a
-- reader of a tenth of a test table of 2 million walked 20,000 matches of each: 0.6 s for a short prompt, 1.5 s for
-- a pasted paragraph (DEV-33138). So once the sample has its index, each stem is counted in it first,
-- and one that enough of it holds (stems_sampled) counts as p_limit. The rest are counted in full. Which
-- chunks are in the sample hangs on their random ids alone, and both counts are the caller's: so the
-- number still never turns on what only others may read, nor on when ANALYZE last ran. ownWords in
-- query.ts, which reads a small workspace without this, asks its own chunks of the sample the same.
-- Of a long prompt, the stems that a part of the sample settles are named first (stems_surely_common),
-- which changes when a stem is found to be common and never whether.
--
-- The stems of p_stems must be distinct. One given twice comes back in one row when that part settled it and
-- in two when it was counted, so the number of rows would hang on chance. Recall's are: they come from a
-- tsvector (promptWords in query.ts).
create or replace function stems_held(p_stems text[], p_limit integer, p_under text[])
returns table (stem text, held integer)
language sql stable security definer set search_path = public, pg_temp as $$
  with asked as materialized (
    select case when stems_sample_ready() then p_stems else '{}' end as stems),
  surely as materialized (
    select c.stem
      from stems_surely_common((select asked.stems from asked), stems_sampled(p_limit), p_under) as c(stem)),
  common as materialized (
    select surely.stem from surely
    union all
    select c.stem
      from stems_counted(array(select s.stem from unnest((select asked.stems from asked)) as s(stem)
                                where s.stem not in (select surely.stem from surely)),
                         stems_sampled(p_limit), p_under, true) as c
     where c.held >= stems_sampled(p_limit))
  select common.stem, p_limit from common
  union all
  select c.stem, c.held
    from stems_counted(array(select s.stem from unnest(p_stems) as s(stem)
                              where s.stem not in (select common.stem from common)),
                       p_limit, p_under, false) as c
$$;
revoke execute on function stems_held(text[], integer, text[]) from public;
grant execute on function stems_held(text[], integer, text[]) to onebrain_app;

-- Which of these stems many chunks of the whole table hold: the rarest first, as long as the chunks
-- that hold them come to no more than p_rows together, the others named.
--
-- It decides no answer, only how words are read: which stems of a longer prompt stems_surely_common
-- (above) tries first, and how a small workspace's recall reads its words. Recall leaves out what
-- the caller may read in more than 2,000 chunks (stems_held above), and a lookup in chunks_matching
-- or a full count there walks every workspace's matches in the GIN index. For a workspace that holds
-- a small share of the table those are mostly other workspaces', so when this names a stem, such a
-- workspace reads its own chunks instead, and counts and ranks them as the index would
-- (packages/domain/src/search/query.ts, ownWords): the same answer, at its own size's cost.
--
-- It reads catalog rows, no table: ANALYZE keeps the 1,000 most common stems of chunks.search, each
-- with its share of the chunks. A stem not among them is held by at most as many chunks as the
-- least of the 1,000, about 1 in 400. A table never analyzed names nothing.
--
-- A definer: pg_stats hides a table's statistics from a role its row-level security applies to
-- (344-search-workspace-vectors.sql).
create or replace function stems_common(p_stems text[], p_rows integer)
returns text[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(stem order by stem), '{}') from (
    select t.stem, sum(t.share * c.reltuples) over (order by t.share, t.stem) as so_far
      from pg_class c
      join pg_stats s
        on s.schemaname = 'public' and s.tablename = 'chunks' and s.attname = 'search' and not s.inherited
     cross join lateral unnest(s.most_common_elems::text::text[], s.most_common_elem_freqs) as t(stem, share)
     where c.oid = 'public.chunks'::regclass and c.reltuples > 0 and t.stem = any(p_stems)) listed
   where so_far > p_rows
$$;
revoke execute on function stems_common(text[], integer) from public;
grant execute on function stems_common(text[], integer) to onebrain_app;
