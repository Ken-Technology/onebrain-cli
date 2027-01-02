-- S-tier memory (DEV-14555): the seven tables of drizzle/0011_stier_tables.sql. Row-level security,
-- one policy per role and command, the grants, the one foreign key Drizzle cannot write, and what
-- the loop role may do on node_meta. 0000's default privileges gave onebrain_app and
-- onebrain_worker all four privileges on each new table and onebrain_loop none; this file takes
-- back what nobody should hold. It sorts after 71-loop-role.sql, which starts by revoking
-- everything from onebrain_loop, and after 103-stage3-tables.sql, which takes node_meta from it,
-- so the loop's grants below are given again on every run. Safe to run again.
--
-- These tables hold ids, counts and labels, never content (but erasures.term_enc, encrypted). A
-- row still says that an item exists and how much it is used, so the API role sees a row only with
-- the item it is about. A memory or an improvement is found by its id with "exists (select 1 from
-- memories m where m.id = ...)", which asks the policy on memories for that one row and not for
-- every memory the caller can read; a node is looked up in readable_node_ids()
-- (102-readable-once.sql, 3.), which dream_runs and quality_daily hash once a statement.

-- A revert points at the improvement it undid. Inside one workspace, and a delete nulls only the
-- id column (see 04-foreign-keys.sql). Its index is improvements_reverted_by_idx (schema.ts).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'improvements_reverted_by_fk') then
    alter table improvements add constraint improvements_reverted_by_fk
      foreign key (workspace_id, reverted_by) references improvements (workspace_id, id)
      on delete set null (reverted_by);
  end if;
end $$;

do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  foreach t in array array[
    'usage_events', 'item_usage', 'memory_links', 'dream_runs', 'quality_samples', 'quality_daily',
    'erasures'
  ] loop
    perform onebrain_deploy.row_security(t);
  end loop;
  -- The worker: its own workspace's rows. Its grants below say which command.
  foreach t in array array[
    'usage_events', 'item_usage', 'memory_links', 'dream_runs', 'quality_samples', 'quality_daily',
    'erasures'
  ] loop
    perform onebrain_deploy.policy(t, t || '_worker', format('create policy %I on %I for all to onebrain_worker using (%s) with check (%s)', t || '_worker', t, wall, wall));
  end loop;
  -- The loop: the workspace wall alone, as in 71-loop-role.sql. node_meta is 103's table; the
  -- loop renews a file's review there (the grants below say which columns).
  foreach t in array array[
    'usage_events', 'item_usage', 'memory_links', 'dream_runs', 'quality_samples', 'node_meta'
  ] loop
    perform onebrain_deploy.policy(t, t || '_loop', format('create policy %I on %I for all to onebrain_loop using (%s) with check (%s)', t || '_loop', t, wall, wall));
  end loop;
end $$;

-- usage_events: a request records the uses of its own caller and reads none back. Counts are read
-- from item_usage. Only about an item the caller can read, as item_usage_app reads it: a member
-- who cannot read a memory must not write feedback_wrong about it, and two such rows revert a
-- change. The memory is found by its id, so the policy on memories runs for that one row and not
-- for every memory the caller can read.
select onebrain_deploy.policy('usage_events', 'usage_events_app_insert', $ddl$
create policy usage_events_app_insert on usage_events for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and principal_id = (select app_principal_id())
              and ((item_kind = 'memory'
                    and exists (select 1 from memories m where m.id = usage_events.item_id))
                   or (item_kind <> 'memory'
                       and case when (select readable_node_ids())[width_bucket(item_id, (select readable_node_ids()))] = item_id
                                then true else false end)))
$ddl$);

-- item_usage: read with the item. A memory through the policy on memories, a file or a skill
-- through the nodes the caller reads.
select onebrain_deploy.policy('item_usage', 'item_usage_app', $ddl$
create policy item_usage_app on item_usage for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and ((item_kind = 'memory'
               and exists (select 1 from memories m where m.id = item_usage.item_id))
              or (item_kind <> 'memory'
                  and case when (select readable_node_ids())[width_bucket(item_id, (select readable_node_ids()))] = item_id
                           then true else false end)))
$ddl$);

-- memory_links: a link is read, and added, only by a caller who reads both memories. A link to a
-- memory the caller cannot read would say that it exists. Nobody but the loop removes one.
select onebrain_deploy.policy('memory_links', 'memory_links_app', $ddl$
create policy memory_links_app on memory_links for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m where m.id = memory_links.memory_id)
         and exists (select 1 from memories m where m.id = memory_links.other_id))
$ddl$);
select onebrain_deploy.policy('memory_links', 'memory_links_app_insert', $ddl$
create policy memory_links_app_insert on memory_links for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and created_by = (select app_principal_id())
              and exists (select 1 from memories m where m.id = memory_links.memory_id)
              and exists (select 1 from memories m where m.id = memory_links.other_id))
$ddl$);

-- dream_runs: read with the folder, or by the person whose private memories the run was on (as
-- the policy on memories reads a private memory).
select onebrain_deploy.policy('dream_runs', 'dream_runs_app', $ddl$
create policy dream_runs_app on dream_runs for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (folder_node_id in (select unnest((select readable_node_ids())))
              or owner_principal_id = (select app_acts_as())))
$ddl$);

-- quality_samples: an admin reads every label (the quality page), anyone else those of the items
-- they read.
select onebrain_deploy.policy('quality_samples', 'quality_samples_app', $ddl$
create policy quality_samples_app on quality_samples for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and ((select is_workspace_admin())
              or (item_kind = 'memory'
                  and exists (select 1 from memories m where m.id = quality_samples.item_id))
              or (item_kind = 'improvement'
                  and exists (select 1 from improvements i where i.id = quality_samples.item_id))))
$ddl$);

-- quality_daily: numbers. Every member reads the rows of the whole workspace, as with
-- activity_daily; a folder's row goes with the folder; an admin reads all.
select onebrain_deploy.policy('quality_daily', 'quality_daily_app', $ddl$
create policy quality_daily_app on quality_daily for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and (folder_node_id is null
              or (select is_workspace_admin())
              or folder_node_id in (select unnest((select readable_node_ids())))))
$ddl$);

-- erasures: only a workspace admin asks for one, under their own name, and only admins see them.
-- is_workspace_admin() is true for a member alone, and an agent is no member.
select onebrain_deploy.policy('erasures', 'erasures_app', $ddl$
create policy erasures_app on erasures for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select is_workspace_admin()))
$ddl$);
select onebrain_deploy.policy('erasures', 'erasures_app_insert', $ddl$
create policy erasures_app_insert on erasures for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()) and (select is_workspace_admin())
              and requested_by = (select app_principal_id()))
$ddl$);

-- memory_evidence (70-loop-tables.sql's table): remember adds a duplicate save's source as evidence
-- of the memory it matched. Only on a memory the caller may write (a folder memory where can_write
-- holds, or the caller's own private one) and with a source the caller reads. Both are found by id,
-- so can_write runs once and not for every memory the caller can read.
select onebrain_deploy.policy('memory_evidence', 'memory_evidence_app_insert', $ddl$
create policy memory_evidence_app_insert on memory_evidence for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id())
              and exists (select 1 from memories m
                           where m.id = memory_evidence.memory_id
                             and ((m.folder_node_id is not null and can_write(m.folder_node_id))
                                  or (m.folder_node_id is null
                                      and m.owner_principal_id = (select app_acts_as()))))
              and exists (select 1 from source_items s
                           where s.id = memory_evidence.source_item_id))
$ddl$);

-- Grants. Revoking a table privilege also drops its column grants, so this is safe to run again.
revoke all on usage_events, item_usage, memory_links, dream_runs, quality_samples, quality_daily,
  erasures from onebrain_app, onebrain_worker, onebrain_loop;
grant insert on usage_events, memory_links, erasures to onebrain_app;
grant select on item_usage, memory_links, dream_runs, quality_samples, quality_daily, erasures
  to onebrain_app;
-- The worker rolls use events up, writes the daily quality numbers and runs an erasure. The
-- digest email lists merges and archives (dream_runs) and contradictions (memory_links).
grant select, update, delete on usage_events to onebrain_worker;
grant select, insert, update, delete on item_usage, quality_daily to onebrain_worker;
grant select on memory_links, dream_runs, quality_samples to onebrain_worker;
grant select, update on erasures to onebrain_worker;
-- The loop records what it used, links and unlinks memories (the one table it deletes from: a
-- link holds two ids and says nothing about who may see what), runs the dream pass and labels
-- samples.
grant select, insert on usage_events, quality_samples to onebrain_loop;
grant select on item_usage to onebrain_loop;
grant select, insert, delete on memory_links to onebrain_loop;
grant select, insert, update on dream_runs to onebrain_loop;
-- 70-loop-tables.sql revokes all on memory_evidence from onebrain_app and grants select; this file
-- sorts after it, so the insert is given again on every run.
grant insert on memory_evidence to onebrain_app;
-- A review renewal, and nothing else on node_meta: tags, the sensitivity label, the cadence and
-- the description are a person's.
grant select on node_meta to onebrain_loop;
grant insert (node_id, workspace_id, review_by, reviewed_at, reviewed_by, updated_by, updated_at)
  on node_meta to onebrain_loop;
grant update (review_by, reviewed_at, reviewed_by, updated_by, updated_at)
  on node_meta to onebrain_loop;
