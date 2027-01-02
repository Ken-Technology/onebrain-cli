-- DEV-20542: how many memories each place holds, by status and kind, kept current by triggers on
-- memories (the tables are drizzle/0033_memory_counts.sql). GET tree's memoryCount and the
-- Memories page's totals read the sums. Also the one way to set workspaces.agents_may_widen.
-- Safe to run again.
--
-- A place is a folder, or one person's memories that have no folder. A count is the sum of its
-- key's rows, and the triggers only ever add rows: a statement adds one row per place, status and
-- kind it changed, with what it added (or, below zero, took away). They never update a row in
-- place, as 301-model-usage-days.sql does for model_usage: that would hold the row's lock until
-- the saving transaction ends, and the loop's jobs save several memories in one transaction with
-- an audit event after each (loop/save.ts), which holds the workspace's audit lock to the end.
-- Two such jobs would then wait for each other, one on the count row and one on the audit lock.
-- An insert waits for nothing. The worker's memory-counts job folds a key's rows into one
-- (memory_counts_compact below).
--
-- Exact, never an estimate: a row is added in the statement that changes memories, so it commits
-- or rolls back with it.

select onebrain_deploy.row_security('memory_counts');
select onebrain_deploy.row_security('memory_count_fills');

-- A folder's rows show to whoever reads the folder, and a person's own rows to that person: the
-- rule of memories_app (371-access-keys.sql, asked as 102-readable-once.sql says), so a count never
-- says more than the list would.
select onebrain_deploy.policy('memory_counts', 'memory_counts_app', $ddl$
create policy memory_counts_app on memory_counts for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (case when (select readable_node_ids())[width_bucket(folder_node_id, (select readable_node_ids()))] = folder_node_id
                   then true else false end
              or (folder_node_id is null and owner_principal_id = app_acts_as())))
$ddl$);
-- Every table has a policy for the API role; this one shows it nothing.
select onebrain_deploy.policy('memory_count_fills', 'memory_count_fills_app', $ddl$
create policy memory_count_fills_app on memory_count_fills for select to onebrain_app using (false)
$ddl$);

-- 0000's default privileges gave onebrain_app and onebrain_worker all four on the new tables.
-- Nobody but the functions below (as the owner) writes either, and only the API reads the counts.
revoke all on memory_counts, memory_count_fills from onebrain_app, onebrain_worker, onebrain_loop;
grant select on memory_counts to onebrain_app;

-- Whether this run is the first to make the triggers: read before they are stated, used at the
-- end of this file. Transaction-local, like onebrain_deploy.defer. 324-stier-captured-by.sql reads
-- the same trigger to run its one-off audit scan on this run alone: a rename here runs it again.
select set_config('onebrain_deploy.memory_counts_new',
  case when exists (select 1 from pg_trigger
                     where tgrelid = 'memories'::regclass and tgname = 'memories_count_insert'
                       and not tgisinternal)
       then '' else 'on' end, true);

-- One function for the three triggers. A definer: no role but the owner writes memory_counts.
--
-- While a workspace's first fill runs (a memory_count_fills row with no done_at), a change counts
-- only for a memory the fill has already passed (its id at or before cursor_id): the fill counts
-- the others when it reaches them, as they are then. The shared lock keeps a fill's page out
-- while this transaction runs, and this statement out while a page runs (memory_counts_fill takes
-- it exclusively), so the cursor read here is the one the fill's next page starts from and no
-- memory is counted twice or missed. Once every fill is done, nothing is locked.
--
-- A memory of a workspace that is being deleted adds nothing: its rows went with the workspace.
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
              from new_rows n) d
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
              from old_rows o) d
     where exists (select 1 from workspaces w where w.id = d.workspace_id)
       and not exists (select 1 from memory_count_fills f
                        where f.workspace_id = d.workspace_id and f.done_at is null
                          and (f.cursor_id is null or d.id > f.cursor_id))
     group by 1, 2, 3, 4, 5;
  else
    -- Only the memories whose place, status or kind changed: most updates change none of them
    -- (a tier, a check, targeted_at) and add no row.
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select d.workspace_id, d.folder_node_id, d.owner_id, d.status, d.kind, sum(d.n)::int
      from (select n.workspace_id, n.id, n.folder_node_id,
                   case when n.folder_node_id is null then n.owner_principal_id end as owner_id,
                   n.status, coalesce(n.kind, 'fact') as kind, 1 as n
              from new_rows n
              join old_rows o on o.id = n.id
             where (n.folder_node_id, case when n.folder_node_id is null then n.owner_principal_id end,
                    n.status, coalesce(n.kind, 'fact'))
                   is distinct from
                   (o.folder_node_id, case when o.folder_node_id is null then o.owner_principal_id end,
                    o.status, coalesce(o.kind, 'fact'))
            union all
            select o.workspace_id, o.id, o.folder_node_id,
                   case when o.folder_node_id is null then o.owner_principal_id end,
                   o.status, coalesce(o.kind, 'fact'), -1
              from old_rows o
              join new_rows n on n.id = o.id
             where (n.folder_node_id, case when n.folder_node_id is null then n.owner_principal_id end,
                    n.status, coalesce(n.kind, 'fact'))
                   is distinct from
                   (o.folder_node_id, case when o.folder_node_id is null then o.owner_principal_id end,
                    o.status, coalesce(o.kind, 'fact'))) d
     where exists (select 1 from workspaces w where w.id = d.workspace_id)
       and not exists (select 1 from memory_count_fills f
                        where f.workspace_id = d.workspace_id and f.done_at is null
                          and (f.cursor_id is null or d.id > f.cursor_id))
     group by 1, 2, 3, 4, 5
    having sum(d.n) <> 0;
  end if;
  return null;
end $$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function memory_counts_apply() from public;

-- Per statement, with the statement's rows: a move of 200 memories adds one row per place, status
-- and kind, not 400. A trigger with transition tables has one event and takes no column list, so
-- the update trigger fires for every update of memories and finds most of them changed nothing.
select onebrain_deploy.trigger('memories', 'memories_count_insert', $ddl$
create trigger memories_count_insert after insert on memories
  referencing new table as new_rows
  for each statement execute function memory_counts_apply()
$ddl$);
select onebrain_deploy.trigger('memories', 'memories_count_delete', $ddl$
create trigger memories_count_delete after delete on memories
  referencing old table as old_rows
  for each statement execute function memory_counts_apply()
$ddl$);
select onebrain_deploy.trigger('memories', 'memories_count_update', $ddl$
create trigger memories_count_update after update on memories
  referencing old table as old_rows new table as new_rows
  for each statement execute function memory_counts_apply()
$ddl$);

-- The first fill, a page at a time (the worker's memory-counts job, packages/domain/src/backfill/
-- memory-counts.ts): counts the next p_limit memories of the workspace after its cursor, in id
-- order, as they are now, and moves the cursor to the last of them. A page with fewer than
-- p_limit ends the fill. Answers how many it counted and whether the fill is done; (0, true) for
-- a workspace with no fill row or one already done. A migration may not read memories
-- (packages/db/test/migrate-guard.test.ts): on a large table that is over a million rows under one lock.
-- The exclusive lock is the other half of memory_counts_apply's shared one. It waits at most two
-- seconds and then answers (-1, false), so the job tries again later: while a page waits for an
-- open write that holds the shared side, every new write of the workspace queues behind the
-- page, and a long write must not hold them all for its whole length.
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
           m.status, coalesce(m.kind, 'fact') as kind
      from memories m
     where m.workspace_id = p_workspace and (v_cursor is null or m.id > v_cursor)
     order by m.id
     limit p_limit
  ), added as (
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select p_workspace, p.folder_node_id, p.owner_id, p.status, p.kind, count(*)::int
      from page p group by 2, 3, 4, 5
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

-- The workspaces whose first fill is not done, for the job: the worker's connection has no
-- workspace until a job sets one (112-stier-workspaces.sql). Ids only.
create or replace function memory_count_fills_pending() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select f.workspace_id from memory_count_fills f where f.done_at is null order by 1
$$;

-- Folds every key that has more than one row into one row with their sum, and drops a key whose
-- sum is zero (the last memory of a place and kind went, or a folder was purged). One statement:
-- a reader sees the rows before it or the row after it, never both. A row another statement adds
-- meanwhile is not in its snapshot and stays for the next run. Every workspace at once: the job
-- has none set. Answers how many rows it removed.
create or replace function memory_counts_compact() returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_removed integer;
begin
  with many as (
    select c.workspace_id, c.folder_node_id, c.owner_principal_id, c.status, c.kind
      from memory_counts c
     group by 1, 2, 3, 4, 5
    having count(*) > 1 or sum(c.count) = 0
  ), gone as (
    delete from memory_counts c using many k
     where c.workspace_id = k.workspace_id
       and c.folder_node_id is not distinct from k.folder_node_id
       and c.owner_principal_id is not distinct from k.owner_principal_id
       and c.status = k.status and c.kind = k.kind
    returning c.workspace_id, c.folder_node_id, c.owner_principal_id, c.status, c.kind, c.count
  ), folded as (
    insert into memory_counts (workspace_id, folder_node_id, owner_principal_id, status, kind, count)
    select g.workspace_id, g.folder_node_id, g.owner_principal_id, g.status, g.kind, sum(g.count)::int
      from gone g
     where exists (select 1 from workspaces w where w.id = g.workspace_id)
     group by 1, 2, 3, 4, 5
    having sum(g.count) <> 0
  )
  select count(*)::int into v_removed from gone;
  return v_removed;
end $$;

-- Whether the transaction's workspace is still in its first fill: until it is done, a count of
-- the memories it held before the triggers may read low, even 0. The API role reads no fill row
-- (memory_count_fills_app shows it nothing), so this definer answers the one bit: GET memories/
-- counts and GET tree's counts say `counting` and the web app shows "Counting..." meanwhile.
create or replace function memory_counts_filling() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from memory_count_fills f
                  where f.workspace_id = app_workspace_id() and f.done_at is null)
$$;

revoke execute on function memory_counts_filling() from public;
grant execute on function memory_counts_filling() to onebrain_app;

revoke execute on function memory_counts_fill(uuid, integer), memory_count_fills_pending(),
  memory_counts_compact() from public;
grant execute on function memory_counts_fill(uuid, integer), memory_count_fills_pending(),
  memory_counts_compact() to onebrain_worker;

-- Whether an agent key may move a memory into a folder with more readers than it had
-- (memories/move.ts). The app roles may only read workspaces, so this definer function is the one
-- way to set it, like set_capture_folder (44-capture-folder.sql). lifecycle_check_admin
-- (41-lifecycle.sql) refuses anyone but a person who is an admin of the transaction's workspace.
create or replace function set_agents_may_widen(p_workspace uuid, p_on boolean) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform lifecycle_check_admin(p_workspace);
  update workspaces set agents_may_widen = coalesce(p_on, false) where id = p_workspace;
end $$;

revoke execute on function set_agents_may_widen(uuid, boolean) from public;
grant execute on function set_agents_may_widen(uuid, boolean) to onebrain_app;

-- On the run that first makes the triggers: every workspace there is gets a fill row, so the
-- worker counts the memories it already holds. The triggers are made first (migrate.ts would make
-- them at the end of its transaction), which locks memories against writes until this
-- transaction commits: a memory committed before the lock is counted by the fill, one committed
-- after it by its trigger, and a workspace made after this statement's snapshot can hold no
-- memory the triggers missed. A later run, and a database made new, seed nothing: a workspace
-- with no row is counted from its first memory.
do $$
begin
  if coalesce(current_setting('onebrain_deploy.memory_counts_new', true), '') = 'on' then
    perform onebrain_deploy.apply_definitions();
    insert into memory_count_fills (workspace_id)
    select w.id from workspaces w
    on conflict (workspace_id) do nothing;
  end if;
end $$;
