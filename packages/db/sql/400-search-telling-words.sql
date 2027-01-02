-- The words half of search lets a question's telling words choose the chunks it ranks (DEV-32859).
-- Safe to run again.
--
-- fullText (packages/domain/src/search/query.ts) ORs the question's stems, and chunks_matching
-- (304-search-words-ranked.sql) reads and ranks every chunk that holds any of them. A sentence
-- always has a few stems that a fifth to a half of the workspace holds, so it ranked most of the
-- workspace: 3 s in a test one of over a million chunks, where one rare word took 86 ms. Most searches
-- are sentences.
--
-- chunks_telling gives what chunks_matching gives, read from fewer chunks. telling_query picks them:
-- the chunks that hold one of the question's rare stems, or its rarest common stems together. Every
-- stem still ranks them. A chunk that holds only a common stem or two is what it leaves unread. When
-- fewer than p_enough chunks come back (a rare name, a narrow folder, a key's path prefix), it lets
-- more chunks in, twice as many and then eight times, and at last asks for every match, as before
-- this file: so a question whose only match is through a common stem still finds it, and a search
-- never gets fewer hits than before. Which hits can change: once p_enough chunks hold the telling
-- stems, one that holds none of them is not ranked. The steps between are DEV-33138's: on a test table
-- of 2 million memories "when does Thackwell go live? last month" had 6 of the 50 in the first step, 50 in the
-- second after 0.2 s more, and took 3 s where every match was the second step.
--
-- A step adds to the ones before it. What they found holds the question's most telling stems, and it
-- comes first among equal ranks: ts_rank knows no rare word, so the two chunks with "clawback" ranked
-- level with 320 that hold only "ledger", and their random ids decided, seven times in ten, that the
-- question lost them. When every match is ranked the order is chunks_matching's alone, as before.
--
-- The ids come best first, whichever step found them: fullText reads them back in this order and stops
-- once it has enough (DEV-34368).
--
-- What it does not make faster: a question of one common stem, and one whose telling stems find
-- fewer than p_enough at every step. Both rank every match, as before.
--
-- Access stays in chunks_matching, unchanged: both calls go through it with the caller's filters,
-- so this file can only narrow which matches it ranks. The image before this one calls
-- chunks_matching itself and keeps working after a rollback.

-- The question p_query (stems joined by |, as fullText builds it), narrowed to its telling stems.
-- Null when there is nothing to narrow: all its stems together are in p_budget chunks or fewer, it
-- is one common stem, or chunks was never analyzed.
--
-- How many chunks hold a stem comes from ANALYZE's statistics of chunks.search: its 1,000 most
-- common stems, each with its share of the chunks. A stem that is not listed is rare. The numbers
-- are of the whole table, not of one workspace, since the index reads the whole table's matches. So
-- which of their own hits a caller gets can depend on text they may not read, another workspace's
-- too: on whether a stem is in more than about p_budget chunks of the table, and on which of the
-- common stems are the rarest. What they may not read is never among the hits. Only chunks_telling
-- may call this.
--
--   * The rare stems: from the rarest up, while together they are in at most p_budget chunks. Any
--     one of them picks a chunk.
--   * The common stems: the rest. The rarest two or more of them, as many as it takes for about
--     p_budget chunks to hold them all (their shares multiplied, as if words fell independently;
--     added up as logarithms, as the product for hundreds of stems is too small for a float8),
--     pick a chunk together. When even all of them are in more than that, they pick only if there
--     is no rare stem.
--
-- 40,000 chunks take about 100 ms to read and rank. On a test workspace of a million chunks, 30
-- questions kept all of their 10 best hits with it. With 20,000 they kept 9.8 of 10, and with the
-- rare stems alone, without the common ones together, 7.7.
--
-- The result is `pick | (first & rest)`. `rest` is any of the stems pick does not name, and `first` is
-- the rarest rare stem, or with none the common ones together: a part of pick, so the result matches
-- what pick matches. ts_rank scores a query whose top is | by which of all its stems a chunk holds,
-- whatever the tree below and however often it names a stem, so chunks_matching, which matches and
-- ranks by one query, ranks by every stem of the question and gives each chunk the score p_query
-- gives it. Each time a stem is named costs a read of its list in the index and a place in the sort
-- ts_rank does for every chunk, so only first's are named twice. When pick is the common ones together
-- and they are all there is, it is `pick | pick`: the top must stay |.
create or replace function telling_query(p_query tsquery, p_budget integer default 40000)
returns tsquery
language sql stable set search_path = public, pg_temp as $$
  with held as materialized (
    select s.most_common_elems::text::text[] as stems, s.most_common_elem_freqs as shares,
           c.reltuples::float8 as chunks
      from pg_class c
      join pg_stats s
        on s.schemaname = 'public' and s.tablename = 'chunks' and s.attname = 'search'
       and not s.inherited
     where c.oid = 'public.chunks'::regclass and c.reltuples > 0 and p_query::text like '% | %'
  ),
  stems as (
    select term, share, chunks, sum(share * chunks) over (order by share, term) as any_of
      from (select array_to_tsvector(array[q.stem])::text as term, h.chunks,
                   coalesce(h.shares[array_position(h.stems, q.stem)], 0)::float8 as share
              from held h, unnest(tsvector_to_array(replace(p_query::text, ' | ', ' ')::tsvector)) as q(stem)) s
  ),
  common as (
    select term, row_number() over rarest as nth, sum(ln(share)) over rarest + ln(chunks) as ln_all_of
      from stems where any_of > p_budget
    window rarest as (order by share, term)
  ),
  rare as (
    select string_agg(term, ' | ') as terms, (array_agg(term order by share, term))[1] as rarest
      from stems where any_of <= p_budget
  ),
  upto as (
    select coalesce(min(nth) filter (where nth > 1 and ln_all_of <= ln(p_budget)),
                    case when count(*) > 1 and (select rarest from rare) is null then count(*) end, 0) as nth
      from common
  ),
  picked as (
    select string_agg(term, ' & ') filter (where c.nth <= u.nth) as together,
           string_agg(term, ' | ') filter (where c.nth > u.nth) as rest
      from common c, upto u
    having count(*) > 0
  )
  select coalesce(q.pick || (q.first && q.rest), case when q.rare then q.pick else q.pick || q.pick end)
    from (select nullif(concat_ws(' | ', r.terms, p.together), '')::tsquery as pick,
                 coalesce(r.rarest, p.together)::tsquery as first, p.rest::tsquery as rest,
                 r.rarest is not null as rare
            from picked p, rare r) q
$$;
revoke execute on function telling_query(tsquery, integer) from public;

create or replace function chunks_telling(
  p_query tsquery, p_limit integer, p_kinds text[], p_under text[], p_scope text[],
  p_tags text[], p_sensitivity text[], p_archived boolean, p_from timestamptz,
  p_to timestamptz, p_memory_kinds text[], p_enough integer
) returns setof uuid
language plpgsql stable security definer set search_path = public, pg_temp
rows 500 as $$
declare
  v_budget integer;
  v_telling tsquery;
  v_before tsquery;
  v_ids uuid[] := '{}';
begin
  foreach v_budget in array array[40000, 80000, 320000] loop
    v_telling := telling_query(p_query, v_budget);
    -- Null: every match is within the budget, or there is nothing to choose by.
    exit when v_telling is null;
    -- A wider budget can name the same stems again.
    continue when v_telling = v_before;
    v_ids := v_ids || array(
      select m.id from chunks_matching(v_telling, p_limit, p_kinds, p_under, p_scope, p_tags,
                         p_sensitivity, p_archived, p_from, p_to, p_memory_kinds) with ordinality as m(id, nth)
       where m.id <> all (v_ids) order by m.nth);
    if cardinality(v_ids) >= p_enough then
      if v_before is null then
        return query select unnest(v_ids);
      else
        return query select c.id from unnest(v_ids) with ordinality as m(id, nth)
                       join chunks c on c.id = m.id order by ts_rank(c.search, p_query) desc, m.nth;
      end if;
      return;
    end if;
    v_before := v_telling;
  end loop;
  return query select chunks_matching(p_query, p_limit, p_kinds, p_under, p_scope, p_tags,
                 p_sensitivity, p_archived, p_from, p_to, p_memory_kinds);
end
$$;
revoke execute on function chunks_telling(tsquery, integer, text[], text[], text[], text[], text[],
                                          boolean, timestamptz, timestamptz, text[], integer)
  from public;
grant execute on function chunks_telling(tsquery, integer, text[], text[], text[], text[], text[],
                                         boolean, timestamptz, timestamptz, text[], integer)
  to onebrain_app;
