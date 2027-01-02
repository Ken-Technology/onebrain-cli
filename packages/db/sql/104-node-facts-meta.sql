-- Web wiring, Stage 3, task 69a (DEV-11994): node_details with each node's metadata and the
-- original of a file's current version, for a whole listing in one call (loadNodeFacts in
-- packages/domain/src/tree/nodes.ts).
--
-- A new function, not a new copy of node_facts or node_details (101-node-restricted.sql,
-- 102-readable-once.sql): the sql/ files all run again, in order, whenever one changes, so those
-- files run `create or replace` with their own columns before this one on every run, and
-- `create or replace` cannot change the columns a function returns.
--
-- It answers for exactly the ids node_facts answers for (the current workspace, a node the caller
-- may read, not deleted), with node_details' columns as they are, and adds from node_meta the tags
-- (empty when the node has no row), the sensitivity and the review date, and from file_blobs the
-- original of a file's current version: the row with the greatest version at or below
-- current_version. Folders and skills have none. The description is not here: a listing never
-- decrypts it. A definer function, like node_details, because the policies on node_meta and
-- file_blobs read the caller's readable set again for each table a statement joins; it runs as
-- their owner and reads only the rows of ids node_facts returned. Safe to run again.
create or replace function node_facts_meta(p_ids uuid[])
returns table (id uuid, level text, restricted boolean, owner_id uuid, size_bytes integer,
               tags text[], sensitivity text, review_by date, original_version integer,
               original_media_type text, original_size_bytes integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select d.id, d.level, d.restricted, d.owner_id, d.size_bytes,
         coalesce(m.tags, '{}'::text[]), m.sensitivity, m.review_by,
         o.version, o.media_type, o.size_bytes
  from node_details(p_ids) d
  join nodes n on n.id = d.id
  left join node_meta m on m.node_id = d.id
  left join lateral (
    select b.version, b.media_type, b.size_bytes
    from file_blobs b
    where b.node_id = d.id and n.kind = 'file' and b.version <= coalesce(n.current_version, 0)
    order by b.version desc
    limit 1
  ) o on true
$$;

revoke execute on function node_facts_meta(uuid[]) from public;
grant execute on function node_facts_meta(uuid[]) to onebrain_app;
