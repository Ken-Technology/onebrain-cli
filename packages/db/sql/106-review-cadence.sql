-- Web wiring, Stage 3, fix 79j (DEV-11994): the review cadence that applies to a node, for POST
-- nodes/reviewed (markReviewed, packages/domain/src/tree/meta.ts).
--
-- The cadence is the review_every_days of the node itself, or else of the nearest folder above it
-- that has one. A definer function, for the reason reviewers_of (104-reviewers.sql) is one: an
-- editor may hold a grant on one file inside a restricted folder they cannot see, and under
-- row-level security that folder's node_meta row is hidden from them, so the file would look as
-- if no cadence applied and Mark reviewed would clear its review date. It answers for the current
-- workspace and only for a node the caller can read (node_facts, 101-node-restricted.sql): a
-- hidden node, a deleted one, another workspace's and an unknown id all get null. It answers the
-- number of days only, never which folder set it. Safe to run again.
create or replace function review_cadence(p_node uuid) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select m.review_every_days
    from node_facts(array[p_node]) f
    join nodes n on n.id = f.id
    join node_meta m on m.workspace_id = n.workspace_id
                    and m.node_id = any (n.ancestors || n.id)
                    and m.review_every_days is not null
   order by array_position(n.ancestors || n.id, m.node_id) desc
   limit 1
$$;

revoke execute on function review_cadence(uuid) from public;
grant execute on function review_cadence(uuid) to onebrain_app;
