-- DEV-32610: memory_counts holds the open memories only, those with no access keys. A count row shows
-- to everyone who reads its folder, so with a hidden memory in it the number would be one more than
-- the list, and say that something is hidden. The memories with keys are counted live, for each
-- caller, by countMemories (packages/domain/src/memories/counts.ts). Safe to run again.
--
-- memory_counts_apply and memory_counts_fill as 345-memory-counts.sql states them, where the why of
-- the rest is, with that one condition more. Its triggers stay: the update one has no column list, so
-- it fires for a change of access_keys too. Nothing is counted again: no memory had a key before this
-- file, so every count there is counts open memories.

create or replace function memory_counts_apply() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from memory_count_fills f where f.done_at is null) then
    if tg_op = 'DELETE' then
      perform pg_advisory_xact_lock_shared(hashtextextended('memory-counts:' || f.workspace_id::text, 0))
         from memory_count_fills f
        where f.done_at is null and f.workspace_id in (select o.workspace_id from old_rows o)
        order by f.workspace_id;
    else
      perform pg_advisory_xact_lock_shared(hashtextextended('memory-counts:' || f.workspace_id::text, 0))
         from memory_count_fills f
        where f.done_at is null and f.workspace_id in (select n.workspace_id from new_rows n)
        order by f.workspace_id;
    end if;
  end if;

  if tg_op = 'INSERT' then
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select d.workspace_id, d.folder_node_id, d.owner_id, d.status, d.kind, count(*)::int
      from (select n.workspace_id, n.id, n.folder_node_id,
                   case when n.folder_node_id is null then n.owner_principal_id end as owner_id,
                   n.status, coalesce(n.kind, 'fact') as kind
              from new_rows n
             where coalesce(cardinality(n.access_keys), 0) = 0) d
     where exists (select 1 from workspaces w where w.id = d.workspace_id)
       and not exists (select 1 from memory_count_fills f
                        where f.workspace_id = d.workspace_id and f.done_at is null
                          and (f.cursor_id is null or d.id > f.cursor_id))
     group by 1, 2, 3, 4, 5;
  elsif tg_op = 'DELETE' then
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select d.workspace_id, d.folder_node_id, d.owner_id, d.status, d.kind, -count(*)::int
      from (select o.workspace_id, o.id, o.folder_node_id,
                   case when o.folder_node_id is null then o.owner_principal_id end as owner_id,
                   o.status, coalesce(o.kind, 'fact') as kind
              from old_rows o
             where coalesce(cardinality(o.access_keys), 0) = 0) d
     where exists (select 1 from workspaces w where w.id = d.workspace_id)
       and not exists (select 1 from memory_count_fills f
                        where f.workspace_id = d.workspace_id and f.done_at is null
                          and (f.cursor_id is null or d.id > f.cursor_id))
     group by 1, 2, 3, 4, 5;
  else
    -- Only the memories whose place, status or kind changed, or that opened or closed: the new row
    -- counts when it is open, the old one goes when it was.
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select d.workspace_id, d.folder_node_id, d.owner_id, d.status, d.kind, sum(d.n)::int
      from (select n.workspace_id, n.id, n.folder_node_id,
                   case when n.folder_node_id is null then n.owner_principal_id end as owner_id,
                   n.status, coalesce(n.kind, 'fact') as kind, 1 as n
              from new_rows n
              join old_rows o on o.id = n.id
             where coalesce(cardinality(n.access_keys), 0) = 0
               and (coalesce(cardinality(o.access_keys), 0) > 0
                    or (n.folder_node_id, case when n.folder_node_id is null then n.owner_principal_id end,
                        n.status, coalesce(n.kind, 'fact'))
                       is distinct from
                       (o.folder_node_id, case when o.folder_node_id is null then o.owner_principal_id end,
                        o.status, coalesce(o.kind, 'fact')))
            union all
            select o.workspace_id, o.id, o.folder_node_id,
                   case when o.folder_node_id is null then o.owner_principal_id end,
                   o.status, coalesce(o.kind, 'fact'), -1
              from old_rows o
              join new_rows n on n.id = o.id
             where coalesce(cardinality(o.access_keys), 0) = 0
               and (coalesce(cardinality(n.access_keys), 0) > 0
                    or (n.folder_node_id, case when n.folder_node_id is null then n.owner_principal_id end,
                        n.status, coalesce(n.kind, 'fact'))
                       is distinct from
                       (o.folder_node_id, case when o.folder_node_id is null then o.owner_principal_id end,
                        o.status, coalesce(o.kind, 'fact')))) d
     where exists (select 1 from workspaces w where w.id = d.workspace_id)
       and not exists (select 1 from memory_count_fills f
                        where f.workspace_id = d.workspace_id and f.done_at is null
                          and (f.cursor_id is null or d.id > f.cursor_id))
     group by 1, 2, 3, 4, 5
    having sum(d.n) <> 0;
  end if;
  return null;
end $$;

-- A page still walks every memory, open or not, and answers how many it walked: the cursor passes a
-- hidden one, and the trigger above counts it if it opens later.
create or replace function memory_counts_fill(p_workspace uuid, p_limit integer)
returns table (counted integer, done boolean)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_cursor uuid;
  v_last uuid;
  v_counted integer;
  v_timeout text := current_setting('lock_timeout');
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  if p_limit is null or p_limit < 1 then
    raise exception 'a page counts at least one memory' using errcode = '22023';
  end if;
  perform set_config('lock_timeout', '2s', true);
  begin
    perform pg_advisory_xact_lock(hashtextextended('memory-counts:' || p_workspace::text, 0));
  exception when lock_not_available then
    perform set_config('lock_timeout', v_timeout, true);
    return query select -1, false;
    return;
  end;
  perform set_config('lock_timeout', v_timeout, true);
  select f.cursor_id into v_cursor from memory_count_fills f
   where f.workspace_id = p_workspace and f.done_at is null
     for update;
  if not found then
    return query select 0, true;
    return;
  end if;
  with page as materialized (
    select m.id, m.folder_node_id,
           case when m.folder_node_id is null then m.owner_principal_id end as owner_id,
           m.status, coalesce(m.kind, 'fact') as kind,
           coalesce(cardinality(m.access_keys), 0) = 0 as is_open
      from memories m
     where m.workspace_id = p_workspace and (v_cursor is null or m.id > v_cursor)
     order by m.id
     limit p_limit
  ), added as (
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select p_workspace, p.folder_node_id, p.owner_id, p.status, p.kind, count(*)::int
      from page p where p.is_open group by 2, 3, 4, 5
  )
  select count(*)::int, (select p.id from page p order by p.id desc limit 1)
    into v_counted, v_last from page;
  update memory_count_fills f
     set cursor_id = coalesce(v_last, f.cursor_id),
         done_at = case when v_counted < p_limit then now() end,
         updated_at = now()
   where f.workspace_id = p_workspace;
  return query select v_counted, v_counted < p_limit;
end $$;

-- The grants of 345-memory-counts.sql stand: create or replace keeps them.
