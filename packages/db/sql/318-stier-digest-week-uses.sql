-- S-tier D24, task 199 (DEV-17382): the digest's most used counts the uses of the week asked
-- about. item_usage holds each item's lifetime counts and its last use, so GET digest
-- (packages/domain/src/digest/digest.ts) for a past week ranked lifetimes and left out an item
-- used again since. The uses of a week are in usage_events, which the API role may not read
-- (110-stier-tables.sql: a request records its own uses and reads none back).
--
-- This answers, in the caller's workspace, each item's uses in [p_from, p_to) as item_usage counts
-- a use (read, cited, acted_ok, feedback_useful; a shown is not one), only of the items the caller
-- reads, by item_usage_app's rule (110-stier-tables.sql): a memory as memories_app shows it (in a
-- folder the caller reads, or with no folder and private to the person it acts for), a file or a
-- skill when the caller reads its node. Ids and counts only. The rollup deletes events 90 days
-- after they happened (usage/rollup.ts, KEEP_DAYS), so a week older than that answers nothing.
-- Safe to run again.
--
-- The week's uses are read through usage_events_uses_at_idx: the workspace's use events by time,
-- with the function's own event list as its predicate, so a digest reads the week's uses and not
-- the 90 days of events usage_events_item_idx would give it. A shown, most of the rows, adds no
-- entry. This folder runs inside one transaction on every migrate, so the first build holds a
-- SHARE lock on usage_events: reads go on, use events wait. On a large table, run this first with
-- the admin connection, then migrate:
--   create index concurrently if not exists usage_events_uses_at_idx on usage_events
--     (workspace_id, at) where event in ('read', 'cited', 'acted_ok', 'feedback_useful');
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses: drop it and build again.
select onebrain_deploy.index($ddl$
create index if not exists usage_events_uses_at_idx on usage_events (workspace_id, at)
  where event in ('read', 'cited', 'acted_ok', 'feedback_useful')
$ddl$);

create or replace function digest_week_uses(p_from timestamptz, p_to timestamptz)
returns table (item_kind text, item_id uuid, uses integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.item_kind, e.item_id, count(*)::int
    from usage_events e
   where e.workspace_id = app_workspace_id()
     and e.at >= p_from and e.at < p_to
     and e.event in ('read', 'cited', 'acted_ok', 'feedback_useful')
     and case when e.item_kind = 'memory'
              then exists (select 1 from memories m
                            where m.workspace_id = e.workspace_id and m.id = e.item_id
                              and (m.folder_node_id in (select unnest((select readable_node_ids())))
                                   or (m.folder_node_id is null
                                       and m.owner_principal_id = app_acts_as())))
              else e.item_id in (select unnest((select readable_node_ids())))
         end
   group by e.item_kind, e.item_id
$$;

revoke execute on function digest_week_uses(timestamptz, timestamptz) from public;
-- GET digest only, as the caller inside withPrincipal.
grant execute on function digest_week_uses(timestamptz, timestamptz) to onebrain_app;
