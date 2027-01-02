-- DEV-32571: which of these items the caller was shown today already, so that recordUse
-- (packages/domain/src/usage/record.ts) writes a `shown` once a day for a caller and an item, and says
-- why. The API role may add to usage_events and read nothing of it (110-stier-tables.sql), so this is a
-- definer. It answers about the caller's own rows alone, and only which of the ids it was given. A day
-- is one of UTC. Safe to run again.
--
-- Each item is looked up by usage_events_item_idx from the start of the day, and the first row of the
-- caller ends it: at most one row a caller to pass.
create or replace function usage_shown_today(p_kinds text[], p_ids uuid[])
  returns table (item_kind text, item_id uuid)
  language sql stable security definer set search_path = public, pg_temp as $$
  select x.kind, x.id
    from unnest(p_kinds, p_ids) as x (kind, id)
   cross join lateral (
     select 1 from usage_events e
      where e.workspace_id = (select app_workspace_id()) and e.item_kind = x.kind
        and e.item_id = x.id and e.at >= date_trunc('day', now(), 'UTC')
        and e.event = 'shown' and e.principal_id = (select app_principal_id())
      limit 1) seen
$$;

revoke execute on function usage_shown_today(text[], uuid[]) from public;
grant execute on function usage_shown_today(text[], uuid[]) to onebrain_app;
