-- The words half of search ranks inside chunks_matching and keeps only its best (DEV-16063).
-- Safe to run again.
--
-- 102-search-words.sql's chunks_matching(tsquery) gives every chunk of the workspace that shares a
-- word with the query, and search ranked them all as the caller. Search ORs the query's stems, so
-- a few common words match most of a workspace: in one of a million chunks a question with four
-- of them matched over half, each joined to chunks, nodes, file_versions and memories under their
-- policies, then ranked: about 19 us each, 11 s for one search.
--
-- This form ranks inside and gives the best p_limit ids, best first by ts_rank, then by id, the
-- order search sorts in. Before it cuts, it applies everything search's statement applies, so its
-- p_limit are the best p_limit search would keep and search's 50 are the 50 it gave before:
--   * what the caller may read, as the policies decide it (32-access-fast.sql): chunks_app on the
--     chunk, file_versions_app on a file chunk's version, memories_app on a memory chunk's memory.
--     A node the chunk names is readable whenever the chunk is, and a skill counts when the caller
--     may read it.
--   * what counts, as filters() in packages/domain/src/search/query.ts decides it, which must agree
--     with this: a file chunk of its file's current version, the file not deleted; a memory chunk
--     whose memory is unreviewed or accepted (or archived, with p_archived), not expired, its folder
--     not deleted.
--   * the filters:
--     p_kinds         file, skill, memory: a file chunk counts as a skill when a skill is one of
--                     its file's ancestors
--     p_under         path prefixes the chunk's node lies at or under, all of them (the folder
--                     asked for, the key's path prefix)
--     p_scope         path prefixes, any of them (D20)
--     p_tags          file chunks whose file carries every tag (69b)
--     p_sensitivity   file chunks whose file has one of these sensitivities
--     p_from, p_to    the parsed time range (D30): memories valid from p_from on and before p_to;
--                     null leaves that end open. Files are never dropped by it.
--     p_memory_kinds  memories of these kinds, no kind reading as fact (D30); files are never
--                     dropped by it
-- An empty array filters nothing; no array and not p_archived may be null. A memory with no folder
-- has no path, so a prefix of p_under leaves it out, and p_scope keeps it: it is the caller's own
-- wherever it works (task 194). The one thing it leaves to search is a node the caller made in the
-- same transaction, which nodes_app also lets it read: a search makes none.
--
-- It ranks every match the chunk and its node let through, then walks them best first and looks
-- each one's file version or memory up by its id until p_limit pass. A broad question passes
-- almost every match, so it reads a few more than p_limit; a narrow one ("last week") reads more,
-- one index probe each. The first form of this file cut at 500 before those checks: a question
-- whose best 500 were archived, expired or older returned fewer hits than before, down to none.
--
-- Search still joins the ids back to chunks as the caller and applies its whole filter there, so
-- row-level security decides again and this function can only drop rows, never add one. It
-- returns ids only. 373-access-definers.sql states it once more, with the access rules, and drops
-- the one-argument form.
create or replace function chunks_matching(
  p_query tsquery, p_limit integer, p_kinds text[], p_under text[], p_scope text[],
  p_tags text[], p_sensitivity text[], p_archived boolean, p_from timestamptz,
  p_to timestamptz, p_memory_kinds text[]
) returns setof uuid
language sql stable security definer set search_path = public, pg_temp
rows 500 as $$
  with readable as (select unnest((select readable_node_ids())) as id),
  -- The nodes under a skill the caller may read: search reads the skill as the caller.
  in_skill as (
    select n.id from nodes n
     where n.workspace_id = (select app_workspace_id())
       and n.ancestors && array(select s.id from nodes s
                                 where s.workspace_id = (select app_workspace_id()) and s.kind = 'skill'
                                   and s.id in (select id from readable))
  )
  -- Every match that the chunk and its node let through (chunks_app and the filters they decide),
  -- ranked in full. offset 0 keeps the checks below out of this subquery.
  select r.id from (
    select c.id, c.owner_kind, c.owner_id, c.node_id, ts_rank(c.search, p_query) as rank
      from chunks c
     where c.workspace_id = (select app_workspace_id()) and c.search @@ p_query
       and (c.node_id in (select id from readable)
            or (c.node_id is null and c.owner_principal_id = (select app_acts_as())))
       and case
             when c.owner_kind = 'memory' then 'memory' = any (p_kinds)
             when 'file' = any (p_kinds) and 'skill' = any (p_kinds) then true
             when 'file' = any (p_kinds) then c.node_id not in (select id from in_skill)
             when 'skill' = any (p_kinds) then c.node_id in (select id from in_skill)
             else false
           end
       and (cardinality(p_under) = 0 and (cardinality(p_scope) = 0 or c.node_id is null)
            or c.node_id in (
              select n.id from nodes n
               where n.workspace_id = (select app_workspace_id())
                 and not exists (select 1 from unnest(p_under) as p(path)
                                  where not (n.path = p.path or starts_with(n.path, p.path || '/')))
                 and (cardinality(p_scope) = 0
                      or exists (select 1 from unnest(p_scope) as p(path)
                                  where n.path = p.path or starts_with(n.path, p.path || '/')))))
       and (cardinality(p_tags) = 0 and cardinality(p_sensitivity) = 0
            or c.owner_kind = 'file_version' and c.node_id in (
              select nm.node_id from node_meta nm
               where nm.workspace_id = (select app_workspace_id())
                 and nm.tags @> p_tags
                 and (cardinality(p_sensitivity) = 0 or nm.sensitivity = any (p_sensitivity))))
     order by rank desc, c.id
    offset 0
  ) r
  -- Then, best first, what the file version or the memory decides, looked up by its id, until
  -- p_limit pass: a broad question reads a few more than p_limit, a narrow one more. Joined to
  -- every memory before the ranking instead, it took seconds when most memories matched. Each check is
  -- what search's own join gives: file_versions_app or memories_app, then what counts. The version's
  -- file is looked up in readable out here, where Postgres hashes the list once: inside the subquery
  -- it read the list again for every file chunk, every node for an admin (DEV-16936).
   where (r.owner_kind = 'file_version' and (
            select fv.node_id from file_versions fv, nodes n
             where fv.id = r.owner_id and fv.workspace_id = (select app_workspace_id())
               and n.id = r.node_id and n.deleted_at is null and fv.version = n.current_version)
          in (select id from readable))
      or (r.owner_kind = 'memory'
          and exists (
            select 1 from memories m
             where m.id = r.owner_id and m.workspace_id = (select app_workspace_id())
               and (m.folder_node_id in (select id from readable)
                    or (m.folder_node_id is null and m.owner_principal_id = (select app_acts_as())))
               and m.status = any (case when p_archived then array['unreviewed', 'accepted', 'archived']
                                        else array['unreviewed', 'accepted'] end)
               and (m.valid_to is null or m.valid_to > now())
               and (p_from is null or m.valid_from >= p_from)
               and (p_to is null or m.valid_from < p_to)
               and (cardinality(p_memory_kinds) = 0 or coalesce(m.kind, 'fact') = any (p_memory_kinds)))
          and (r.node_id is null
               or exists (select 1 from nodes n where n.id = r.node_id and n.deleted_at is null)))
   order by r.rank desc, r.id
   limit p_limit
$$;

revoke execute on function chunks_matching(tsquery, integer, text[], text[], text[], text[], text[],
                                           boolean, timestamptz, timestamptz, text[])
  from public;
grant execute on function chunks_matching(tsquery, integer, text[], text[], text[], text[], text[],
                                          boolean, timestamptz, timestamptz, text[])
  to onebrain_app;
