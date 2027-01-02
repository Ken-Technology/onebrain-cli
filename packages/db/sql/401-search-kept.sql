-- The chunks a search's filter keeps, when they are few (DEV-33138). Safe to run again.
--
-- Both halves of a search read the whole table's matches, best first, and drop what the filter leaves
-- out: a day's memories among 2 million are one row in 400, each dropped one looked up in chunks and
-- memories, 50 us, and 0.2 ms when it comes from the disk. So "how do I" in a workspace of few
-- procedures took 5 to 18 s, and a key for one folder 2 s. Where a filter keeps few, search asks this
-- first and reads those alone (kept, packages/domain/src/search/query.ts): ranked exactly, or as the
-- only ones a walk looks up.
--
-- What narrows: a time range (memories_valid_from_idx) and memory kinds (memories_kind_created_idx), both
-- at once where the server has built the index for it (memories_kind_valid_from_idx,
-- deploy/selfhost/onebrain-search-index; no file here makes it, a big table would refuse); or the nodes
-- under every prefix of p_under and one of p_scope, or else the nodes the caller may read
-- (chunks_node_idx).
--
-- The answer is null when the filter keeps more than p_most chunks the caller may read, or when the
-- caller may read more than p_read memories of the range and of the kind, each taken alone (of both at
-- once, where their index is there). Every number that decides is a count of rows the caller may read:
-- in a node they read or their own, with keys they hold, live. So no memory a rule hides, none that
-- waits for a decision and nobody else's private one turns ids into null or null into ids, and the
-- search after it takes the same way whatever they hold. Before, a range and a kind were counted in
-- their index alone, every memory of the workspace, and a folder by every chunk in it: a hidden memory
-- more changed the answer (DEV-33138).
--
-- Counting what the caller may read means a look at each row, which the index alone did not need. Two
-- ways, and which one is chosen by the caller's own rows only:
--   * Their places hold no more than p_read open memories (memory_counts, which holds the ones with
--     no access keys): it reads the memories of those places, each folder by memories_folder_idx. That
--     costs what they may read, however many the range holds for others.
--   * Else it reads the range or the kind in its index until p_read + 1 of them are theirs. A kind
--     of which they hold more open ones than that needs no read at all (memory_counts again). Who reads
--     a tenth of a wide range so meets ten rows for each of their own, 1 to 2 us each.
-- With no range, places that hold more open memories than p_most, of the kinds asked for when there are
-- any, hold more chunks too, and the answer is null with no read of a memory or a chunk: "how do I" of
-- somebody who reads a tenth of 2 million. chunks_kept_more, below, says so.
-- A row the caller may not read costs its own look in both, as in chunks_matching: time that grows
-- with each, and no step.
--
-- Access as in chunks_matching (373-access-definers.sql): it gives ids of chunks the caller may read, and
-- search reads each one again as the caller, under the policies and its whole filter. So this can only
-- leave out, never add. What counts of a memory (live, not expired) search checks again too.
--
-- plpgsql with execute: each plan is made for these values, so a filter that is not asked for falls out
-- of it, and a range is priced by its own size. Postgres plans a plain function once for all values.
-- But a workspace filled since Postgres last counted the table looks empty by its id, and where it looks
-- folder by folder it then read the whole workspace once for each folder. So it reads each folder's
-- memories in the order of folders, with sorting off, which only an index on the folder can do. And the
-- chunks of each folder, file or memory in the order of those.

-- Whether these places hold more open memories than p_bound (memory_counts, which holds the ones with no
-- access keys): the nodes of p_nodes and, with p_own, the memories of p_me with no folder. p_kinds: only
-- live ones of these kinds (p_archived: the archived too), or null for every row.
--
-- It goes through the count rows and looks the folder of each up in the list, by halves (102-readable-once.sql,
-- 3.). It used to go through the caller's nodes and look each up in the counts: of tens of thousands few had any,
-- and unpacking the list alone took 6 ms of every search and recall (DEV-38919).
--
-- So the cost is that of the workspace's count rows, under 1 us each, and no longer of what the caller reads.
-- A caller's next file adds next to nothing, but who reads little pays for everybody's folders. A reader of 10
-- nodes pays 0.3 ms more than before at 1,400 rows, 2 ms at 5,000 and 18 ms at 30,000.
-- The two ways cross between 1,400 and 2,800 rows for a reader of 300 nodes, and at about 10,000 for 3,000. The
-- rows also grow between two folds (memory_counts_compact, every 5 minutes), by one for each place, status and
-- kind that a statement changes. Look at this again once a fold leaves 5,000 rows: what to try then is a
-- second way for a short list, `folder_node_id = any (p_nodes)` through memory_counts_place_idx.
--
-- p_nodes must be sorted. In a list that is not, a folder may not be found, and its memories do not count:
-- the answer is then "no more" too often, and chunks_kept reads what it need not. Never the other way round:
-- a folder counts only when it stands in the list, whatever the order. readable_node_ids() gives the list
-- sorted, and chunks_kept sorts what is left of it under a path.
--
-- The list stays out of the plan: given to a statement made with execute it is a constant there, 1.15 MB for
-- 72,000 nodes, and planning around it takes 3 ms, not 0.3. The argument of a function is a parameter. And
-- `(select p_nodes)` reads it once for the statement, where the bare name copies it for each row: 10 times
-- as slow.
--
-- It adds up folder by folder and stops at the first sum above the bound. A table of few pages it reads whole
-- before that, a bigger one through memory_counts_place_idx and no further. A folder's rows are summed first: a
-- move or a change of status leaves one row that adds and one that takes away until the fold
-- (memory_counts_compact), and only a folder's sum is never below zero.
--
-- It believes what it is told of who asks and what they may read. So nobody but chunks_kept may run it, which
-- does as the owner. No definer itself: a role that was let run it all the same would count under the policy
-- of memory_counts, so only what that caller may read, whatever it says. And `create or replace` keeps a grant
-- made by hand, so each run takes it back from every role the product connects as.
create or replace function chunks_kept_more(p_ws uuid, p_nodes uuid[], p_own boolean, p_me uuid,
  p_kinds text[], p_archived boolean, p_bound integer) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select exists (
    select 1 from (
      select sum(c.count) over (rows between unbounded preceding and current row) as so_far
        from ((select sum(c.count) as count from memory_counts c
                where c.workspace_id = p_ws
                  and (select p_nodes)[width_bucket(c.folder_node_id, (select p_nodes))] = c.folder_node_id
                  and (p_kinds is null or (c.kind = any (p_kinds)
                       and (c.status in ('unreviewed', 'accepted') or (p_archived and c.status = 'archived'))))
                group by c.folder_node_id order by c.folder_node_id)
              union all
              select coalesce(sum(c.count), 0) from memory_counts c
               where p_own and c.workspace_id = p_ws and c.folder_node_id is null
                 and c.owner_principal_id = p_me
                 and (p_kinds is null or (c.kind = any (p_kinds)
                      and (c.status in ('unreviewed', 'accepted') or (p_archived and c.status = 'archived'))))) c) s
     where s.so_far > p_bound)
$$;
revoke execute on function chunks_kept_more(uuid, uuid[], boolean, uuid, text[], boolean, integer)
  from public, onebrain_app, onebrain_worker, onebrain_loop;

create or replace function chunks_kept(
  p_most integer, p_read integer, p_kinds text[], p_under text[], p_scope text[],
  p_archived boolean, p_from timestamptz, p_to timestamptz, p_memory_kinds text[]
) returns uuid[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_me uuid := app_acts_as();
  v_keys uuid[] := readable_access_keys();
  v_nodes uuid[] := readable_node_ids();
  v_paths boolean := cardinality(p_under) + cardinality(p_scope) > 0;
  v_range boolean := p_from is not null or p_to is not null;
  v_of_kinds boolean := cardinality(p_memory_kinds) > 0;
  v_by_memory boolean := 'memory' = any (p_kinds) and (v_range or v_of_kinds);
  v_files boolean := 'file' = any (p_kinds) or 'skill' = any (p_kinds);
  -- A memory with no folder: the caller's own, which a prefix of p_under leaves out and p_scope keeps.
  v_own boolean := cardinality(p_under) = 0 and 'memory' = any (p_kinds);
  -- Both at once, which only memories_kind_valid_from_idx tells without a look at the table.
  v_both boolean := v_of_kinds and v_range
    and coalesce((select i.indisvalid from pg_index i
                   where i.indexrelid = to_regclass('public.memories_kind_valid_from_idx')), false);
  -- What a memory must be for the caller to read it, on `m`: $1 workspace, $5 nodes, $6 own, $7 caller,
  -- $8 archived too, $10 keys.
  c_mine constant text := $c$
        and (m.access_keys is null or m.access_keys <@ $10)
        and (m.status in ('unreviewed', 'accepted') or ($8 and m.status = 'archived'))
        and (m.valid_to is null or m.valid_to > now())$c$;
  c_at constant text := '($2 is null or m.valid_from >= $2) and ($3 is null or m.valid_from < $3)';
  c_of constant text := '(m.kind = any ($4) or (''fact'' = any ($4) and m.kind is null))';
  v_sort constant text := current_setting('enable_sort');
  v_many boolean;
  v_at integer;
  v_of integer;
  v_met integer;
  v_way text;
  v_memories uuid[];
  v_ids uuid[] := '{}';
begin
  if v_paths then
    v_nodes := array(
      select n.id from nodes n
       where n.workspace_id = v_ws and n.id = any (v_nodes)
         and not exists (select 1 from unnest(p_under) as p(path)
                          where not (n.path = p.path or starts_with(n.path, p.path || '/')))
         and (cardinality(p_scope) = 0
              or exists (select 1 from unnest(p_scope) as p(path)
                          where n.path = p.path or starts_with(n.path, p.path || '/')))
       order by n.id);  -- chunks_kept_more looks folders up in it by halves
  end if;
  if v_by_memory and not v_range then
    v_many := chunks_kept_more(v_ws, v_nodes, v_own, v_me, p_memory_kinds, p_archived, least(p_most, p_read));
    if v_many then
      return null;
    end if;
  end if;
  if v_by_memory then
    v_many := chunks_kept_more(v_ws, v_nodes, v_own, v_me, null, p_archived, p_read);
    if not v_many then
      perform set_config('enable_sort', 'off', true);
      execute format($q$
        select (count(*) filter (where s.at))::integer, (count(*) filter (where s.of))::integer,
               coalesce(array_agg(s.id) filter (where s.at and s.of), '{}')
          from (
            select m.id, %1$s as at, (cardinality($4) = 0 or %2$s) as of
              from unnest($5) as n(id)
             cross join lateral (
               select m.id, m.valid_from, m.kind from memories m
                where m.workspace_id = $1 and m.folder_node_id between n.id and n.id %3$s
                order by m.folder_node_id) m
            union all
            select m.id, %1$s, (cardinality($4) = 0 or %2$s)
              from memories m
             where $6 and m.owner_principal_id = $7 and m.folder_node_id is null
               and m.workspace_id = $1 %3$s) s$q$, c_at, c_of, c_mine)
        into v_at, v_of, v_memories
        using v_ws, p_from, p_to, p_memory_kinds, v_nodes, v_own, v_me, p_archived, p_read, v_keys;
      perform set_config('enable_sort', v_sort, true);
      v_met := least(case when v_range then v_at end, case when v_of_kinds then v_of end,
                     case when v_both then cardinality(v_memories) end);
      if v_met > p_read then
        return null;
      end if;
    else
      -- The narrowest first. Each read stops at p_read + 1 of the caller's own, and the first that
      -- ends before that holds every memory the filter keeps.
      v_memories := null;
      if v_of_kinds and not v_both then
        v_many := chunks_kept_more(v_ws, v_nodes, v_own, v_me, p_memory_kinds, p_archived, p_read);
      end if;
      foreach v_way in array case
        when v_both then array['both']
        else array_remove(array[case when v_of_kinds and not v_many then 'kind' end,
                                case when v_range then 'range' end], null) end
      loop
        execute format($q$
          select count(*)::integer, coalesce(array_agg(s.id) filter (where s.rest), '{}')
            from (
              select m.id, %2$s as rest from memories m
               where m.workspace_id = $1 and %1$s
                 and (m.folder_node_id in (select unnest($5))
                      or ($6 and m.folder_node_id is null and m.owner_principal_id = $7)) %3$s
               limit $9 + 1) s$q$,
          case v_way when 'both' then c_at || ' and ' || c_of when 'kind' then c_of else c_at end,
          case v_way when 'both' then 'true' when 'kind' then c_at
                     else '(cardinality($4) = 0 or ' || c_of || ')' end,
          c_mine)
          into v_met, v_memories
          using v_ws, p_from, p_to, p_memory_kinds, v_nodes, v_own, v_me, p_archived, p_read, v_keys;
        exit when v_met <= p_read;
        v_memories := null;
      end loop;
      if v_memories is null then
        return null;
      end if;
    end if;
    if cardinality(v_memories) > p_most then
      return null;
    end if;
    perform set_config('enable_sort', 'off', true);
    v_ids := array(
      select c.id from unnest(v_memories) as m(id)
       cross join lateral (
         select c.id from chunks c
          where c.owner_kind = 'memory' and c.owner_id between m.id and m.id and c.workspace_id = v_ws
            and (c.access_keys is null or c.access_keys <@ v_keys)
          order by c.owner_id) c
       limit p_most + 1);
    perform set_config('enable_sort', v_sort, true);
  elsif 'memory' = any (p_kinds) then
    -- More open memories in the caller's places than p_most: more chunks too, and no read. Else the
    -- chunks of memories in these nodes that the caller holds the keys of, read no further than one
    -- past p_most: the ones it hands over are the ones it counts.
    v_many := chunks_kept_more(v_ws, v_nodes, v_own, v_me, null, p_archived, p_most);
    if v_many then
      return null;
    end if;
    perform set_config('enable_sort', 'off', true);
    v_ids := array(
      select c.id from unnest(v_nodes) as n(id)
       cross join lateral (
         select c.id from chunks c
          where c.workspace_id = v_ws and c.node_id between n.id and n.id and c.owner_kind = 'memory'
            and (c.access_keys is null or c.access_keys <@ v_keys)
          order by c.node_id) c
       limit p_most + 1);
    perform set_config('enable_sort', v_sort, true);
    if cardinality(v_ids) > p_most then
      return null;
    end if;
    if v_own then
      v_ids := v_ids || array(
        select c.id from chunks c
         where c.owner_principal_id = v_me and c.node_id is null and c.workspace_id = v_ws
           and c.owner_kind = 'memory' and (c.access_keys is null or c.access_keys <@ v_keys)
         limit p_most + 1);
    end if;
  end if;
  -- The files, which no range and no kind drops: only a file's node has a version. Each file's chunks in
  -- the order of nodes too: where folders hold thousands of chunks, Postgres took a file for as full, and
  -- read chunks_owner_unique for every file chunk of the table once for each file.
  if v_files and cardinality(v_ids) <= p_most then
    perform set_config('enable_sort', 'off', true);
    v_ids := v_ids || array(
      select c.id from nodes n
       cross join lateral (
         select c.id from chunks c
          where c.workspace_id = v_ws and c.node_id between n.id and n.id and c.owner_kind = 'file_version'
          order by c.node_id) c
       where n.workspace_id = v_ws and n.current_version is not null and n.deleted_at is null
         and n.id = any (v_nodes)
       limit p_most + 1);
    perform set_config('enable_sort', v_sort, true);
  end if;
  return case when cardinality(v_ids) <= p_most then v_ids end;
end
$$;
revoke execute on function chunks_kept(integer, integer, text[], text[], text[], boolean, timestamptz,
                                       timestamptz, text[]) from public;
grant execute on function chunks_kept(integer, integer, text[], text[], text[], boolean, timestamptz,
                                      timestamptz, text[]) to onebrain_app;
