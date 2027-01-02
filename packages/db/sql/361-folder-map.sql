-- DEV-20545: the folder map and the router. The tables are in schema.ts (migration 0034); this
-- file holds their policies and grants, the one function that writes a map's settings, and the
-- one read a save makes to pick its folder. Safe to run again.

select onebrain_deploy.row_security('folder_maps');
select onebrain_deploy.row_security('folder_map_entries');
select onebrain_deploy.row_security('folder_profiles');
select onebrain_deploy.row_security('memory_routes');

-- Whether the caller is a person who is an admin of the transaction's workspace: who may change
-- the map. lifecycle_check_admin's rule (41-lifecycle.sql), as a boolean for the policies below.
create or replace function folder_map_admin() returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select not app_board() and exists (
    select 1
      from workspace_members m
      join principals p on p.id = m.principal_id
     where m.workspace_id = app_workspace_id()
       and m.principal_id = app_principal_id()
       and m.role = 'admin'
       and p.kind = 'user')
$$;

revoke execute on function folder_map_admin() from public;
grant execute on function folder_map_admin() to onebrain_app;

revoke all on folder_maps, folder_map_entries, folder_profiles, memory_routes
  from onebrain_app, onebrain_worker, onebrain_loop;

-- folder_maps. Everyone in the workspace reads the map's settings; only folder_map_put writes
-- what an admin sets, and only the worker what the tuning found.
select onebrain_deploy.policy('folder_maps', 'folder_maps_app', $ddl$
create policy folder_maps_app on folder_maps for select to onebrain_app
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('folder_maps', 'folder_maps_worker', $ddl$
create policy folder_maps_worker on folder_maps for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on folder_maps to onebrain_app;
grant select on folder_maps to onebrain_worker;
grant update (floor, margin, tuned_model_id, tuned_at, tune_precision, tune_coverage, tune_sample,
              tune_routed, tune_reason, tune_folders, profiles_at) on folder_maps to onebrain_worker;

-- folder_map_entries. An entry, and so its line, shows only to whoever reads its folder: a
-- restricted folder's entry never reaches someone who cannot read that folder, whatever the
-- query (folder-map/get.ts also joins nodes through the caller's own policy). A person who is an
-- admin sees every entry, one whose folder was deleted since too, so a save of the map replaces
-- them all, and writes them.
select onebrain_deploy.policy('folder_map_entries', 'folder_map_entries_app', $ddl$
create policy folder_map_entries_app on folder_map_entries for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and ((select folder_map_admin())
              or folder_node_id = any ((select readable_node_ids())::uuid[])))
$ddl$);
select onebrain_deploy.policy('folder_map_entries', 'folder_map_entries_app_insert', $ddl$
create policy folder_map_entries_app_insert on folder_map_entries for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()) and (select folder_map_admin()))
$ddl$);
select onebrain_deploy.policy('folder_map_entries', 'folder_map_entries_app_update', $ddl$
create policy folder_map_entries_app_update on folder_map_entries for update to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select folder_map_admin()))
  with check (workspace_id = (select app_workspace_id()) and (select folder_map_admin()))
$ddl$);
select onebrain_deploy.policy('folder_map_entries', 'folder_map_entries_app_delete', $ddl$
create policy folder_map_entries_app_delete on folder_map_entries for delete to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select folder_map_admin()))
$ddl$);
select onebrain_deploy.policy('folder_map_entries', 'folder_map_entries_worker', $ddl$
create policy folder_map_entries_worker on folder_map_entries for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select, insert, update, delete on folder_map_entries to onebrain_app;
grant select on folder_map_entries to onebrain_worker;

-- folder_profiles. Only the worker's folder-profiles job reads and writes them. A save reads a
-- profile through folder_route alone; the API role sees no row.
select onebrain_deploy.policy('folder_profiles', 'folder_profiles_app', $ddl$
create policy folder_profiles_app on folder_profiles for select to onebrain_app using (false)
$ddl$);
select onebrain_deploy.policy('folder_profiles', 'folder_profiles_worker', $ddl$
create policy folder_profiles_worker on folder_profiles for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
grant select, insert, update, delete on folder_profiles to onebrain_worker;

-- memory_routes: each new memory the router took, with the folder and how (repo, similarity,
-- landing, or stayed and why). A save adds its own row (remember as the API role, the loop's merge
-- as the loop role), the dream time step's rewrite takes the row of the memory it supersedes
-- (memory_route_carry), and a restore of that memory takes it back (memory_route_restore); the
-- worker reads them, to keep the router's own picks out of the profiles
-- and the hold-out, and an admin counts them through folder_map_stats.
select onebrain_deploy.policy('memory_routes', 'memory_routes_app', $ddl$
create policy memory_routes_app on memory_routes for insert to onebrain_app
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('memory_routes', 'memory_routes_loop', $ddl$
create policy memory_routes_loop on memory_routes for insert to onebrain_loop
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('memory_routes', 'memory_routes_worker', $ddl$
create policy memory_routes_worker on memory_routes for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant insert on memory_routes to onebrain_app, onebrain_loop;
grant select on memory_routes to onebrain_worker;

-- The dream time step's rewrite (dream/steps/time.ts) of a memory the router placed: the new
-- memory, which supersedes it in the same folder, takes its row, so while it sits where the
-- router put it it stays out of the profiles and the hold-out as the old one did. Moved, not
-- copied, so folder_map_stats counts the save once; the old memory is retired. Nothing for a
-- memory with no row, a rewrite in another folder, or one that has a row of its own.
create or replace function memory_route_carry(p_from uuid, p_to uuid) returns void
  language sql volatile security definer set search_path = public, pg_temp as $$
  update memory_routes r set memory_id = p_to
    from memories n
   where r.workspace_id = app_workspace_id() and r.memory_id = p_from
     and n.workspace_id = r.workspace_id and n.id = p_to and n.supersedes_id = p_from
     and n.folder_node_id = r.folder_node_id
     and not exists (select 1 from memory_routes t
                      where t.workspace_id = r.workspace_id and t.memory_id = p_to)
$$;

revoke execute on function memory_route_carry(uuid, uuid) from public;
grant execute on function memory_route_carry(uuid, uuid) to onebrain_loop;

-- A restore (memories/restore.ts) of a memory the dream time step rewrote gives the row back: the
-- memory is live again where the router put it and the rewrite that took its row is retired, so
-- the memory stays out of the profiles and the hold-out as it was before its rewrite. From a
-- retired rewrite along the chain the restore follows (each memory.rewrite that supersedes the one
-- before, its row written for it), and only into the same folder, to a live memory with no row of
-- its own. Moved, not copied, as memory_route_carry.
create or replace function memory_route_restore(p_memory uuid) returns void
  language sql volatile security definer set search_path = public, pg_temp as $$
  with recursive chain (id) as (
    select p_memory
    union
    select m.id from chain c
      join audit_events e on e.workspace_id = app_workspace_id()
                         and e.action = 'memory.rewrite' and e.detail->>'supersedes' = c.id::text
      join memories m on m.workspace_id = e.workspace_id and m.id = e.resource_id
                     and m.supersedes_id = c.id
  ), mark as (
    select r.memory_id
      from memory_routes r
      join chain c on c.id = r.memory_id
      join memories m on m.workspace_id = r.workspace_id and m.id = r.memory_id
     where r.workspace_id = app_workspace_id() and r.memory_id <> p_memory
       and m.status = 'retired'
     order by r.created_at desc, r.memory_id
     limit 1
  )
  update memory_routes r set memory_id = p_memory
    from mark, memories o
   where r.workspace_id = app_workspace_id() and r.memory_id = mark.memory_id
     and o.workspace_id = r.workspace_id and o.id = p_memory
     and o.folder_node_id = r.folder_node_id
     and o.valid_to is null and o.status in ('unreviewed', 'accepted')
     and not exists (select 1 from memory_routes t
                      where t.workspace_id = r.workspace_id and t.memory_id = p_memory)
$$;

revoke execute on function memory_route_restore(uuid) from public;
grant execute on function memory_route_restore(uuid) to onebrain_app;

-- GET folder-map/stats: how the router took the workspace's new memories since p_since, counted
-- by how, why one stayed, and the folder it went to (a deleted folder: null), by
-- memory_routes_created_idx. A workspace admin who is a person only (lifecycle_check_admin), as
-- folder_map_put. Counts and paths, never content.
create or replace function folder_map_stats(p_since timestamptz)
  returns table (route_kind text, stay_why text, folder_path text, memories bigint)
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := app_workspace_id();
begin
  perform lifecycle_check_admin(v_workspace);
  return query
    select r.route, r.why, n.path, count(*)
      from memory_routes r
      left join nodes n on n.workspace_id = r.workspace_id and n.id = r.folder_node_id
                       and n.deleted_at is null
     where r.workspace_id = v_workspace and r.created_at >= p_since
     group by r.route, r.why, n.path
     order by count(*) desc, r.route, n.path;
end $$;

revoke execute on function folder_map_stats(timestamptz) from public;
grant execute on function folder_map_stats(timestamptz) to onebrain_app;

-- PUT folder-map: the landing folder and the similarity switch of the transaction's workspace.
-- The one way to write them: lifecycle_check_admin refuses anyone but a person who is an admin.
-- A switch left out (null) stays as it was, and is off for a first map: an admin turns it on
-- once a tuning passed.
-- Every save of the map clears the floor and the margin, so similarity routing is off until the
-- worker tuned them again on the map as it is now (folder-map/profiles.ts): they were found for
-- the folders and descriptions the map had. The domain writes the entries and checks the folder.
create or replace function folder_map_put(p_landing uuid, p_similarity boolean) returns void
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := app_workspace_id();
begin
  perform lifecycle_check_admin(v_workspace);
  insert into folder_maps (workspace_id, landing_node_id, similarity, updated_by, tune_reason)
  values (v_workspace, p_landing, coalesce(p_similarity, false), app_principal_id(), 'not_tuned')
  on conflict (workspace_id) do update
    set landing_node_id = excluded.landing_node_id,
        similarity = coalesce(p_similarity, folder_maps.similarity),
        floor = null, margin = null, tune_reason = 'map_changed',
        updated_by = excluded.updated_by, updated_at = now();
end $$;

revoke execute on function folder_map_put(uuid, boolean) from public;
grant execute on function folder_map_put(uuid, boolean) to onebrain_app;

-- A folder's score for a vector, from its profile: the mean of the cosine with its description's
-- embedding and with the mean of its newest memories, and null unless it has both. A folder that
-- blocks (similarity off) scores the highest of what it has instead: it is never picked, and a
-- memory that looks like it at all must not go to a team folder next to it. The one definition:
-- a save (folder_route) and the tuning (folder-map/profiles.ts) both call it.
create or replace function folder_score(
  p_vector halfvec, p_description halfvec, p_centroid halfvec, p_blocks boolean
) returns real
  language sql immutable parallel safe set search_path = public, pg_temp as $$
  select case
    when p_vector is null then null
    when p_blocks then greatest(1 - (p_vector <=> p_description), 1 - (p_vector <=> p_centroid))
    when p_description is null or p_centroid is null then null
    else ((1 - (p_vector <=> p_description)) + (1 - (p_vector <=> p_centroid))) / 2
  end::real
$$;

revoke execute on function folder_score(halfvec, halfvec, halfvec, boolean) from public;
grant execute on function folder_score(halfvec, halfvec, halfvec, boolean)
  to onebrain_app, onebrain_loop, onebrain_worker;

-- The one read a save makes to pick its folder (packages/domain/src/folder-map/route.ts). No row
-- unless the workspace has a map with a live landing folder and the save is one the router
-- places: p_mode 'named' is remember, which names no folder (p_from null) or the landing folder;
-- p_mode 'captured' is the loop, whose source sits in the workspace's capture folder (p_from).
-- Else one row for the landing folder (kind 'landing') and one per map entry whose folder is
-- live and shared (kind 'entry'), each with:
-- - repo_match: p_repo is one of the entry's repositories.
-- - blocks: the entry has similarity off, or its folder is in a folder whose entry has (its live
--   ancestors), or the last tuning did not let similarity pick it (folder_profiles.pickable: too
--   few held-out memories filed there, or routed there at the point it passed, to hold the bar
--   for it, folder-map/tune.ts). It is never
--   picked, and a memory that looks like it lands.
-- - score: folder_score of p_vector against the entry's profile under p_model, only while
--   similarity routing is on (below) and never for the landing folder or the capture folder,
--   which hold what is not filed yet. A similarity-off entry, or one under it, scores the higher
--   of its two cosines; with no profile under p_model (its description could not be embedded
--   yet) it scores 1, the most a folder can: nothing can be told apart from it, so it blocks every
--   pick and the save lands. The tuning leaves the step off in that state too
--   (restricted_unprofiled, folder-map/profiles.ts). An entry the tuning did not let similarity
--   pick scores as a pick would (the mean), as the tuning replayed it.
-- - writable: whether the saver may write the folder, for the rows a save can pick: the landing
--   folder, a repo match, the best-scoring entry that does not block, and the folders in p_check
--   (the loop's apply asks again about the folders similarity picked for its candidates, without
--   their vectors). 'named' asks for the transaction's own caller (can_write, 30-access.sql).
--   'captured' asks for p_saver, whom the session was captured for, answered by writers_of
--   (95-writers-of.sql): the loop's own role writes everywhere. With no p_saver (two people posted
--   the session) it is false. Null on every other row.
-- - feeds: for 'captured', on a row its saver may write: whether everyone who reads the folder
--   already reads the capture folder (may_feed, 73-readers-of.sql), the rule the loop holds for
--   everything else it writes from a memory. A session's memories, and their quotes, which follow
--   them, never reach anyone who could not read the session (DEV-20545, review B1). Null for
--   'named': a remember caller is saving what it already has.
-- - floor, margin, similarity_on: the map's. On means the admin's switch is on, the tuning set a
--   floor and a margin, and p_model is null or the model they were tuned for.
-- A definer function: the block of a folder the caller may not even see must hold, so the entries
-- are not read through the caller's node policy. It answers the domain, which gives a caller only
-- the folder the save went to, one it may write.
--
-- plpgsql, and p_vector a halfvec: the statement is planned once per connection instead of at
-- every save, and the save's vector is parsed once by the caller's cast, not once per map folder.
-- With 40 map folders that took the read from about 9 ms to what README.md reports ("The folder
-- map and the router").
create or replace function folder_route(
  p_from uuid, p_mode text, p_repo text, p_saver uuid, p_vector halfvec, p_model text,
  p_check uuid[] default null
) returns table (
  kind text, folder_id uuid, path text, repo_match boolean, blocks boolean, score real,
  writable boolean, feeds boolean, floor real, margin real, similarity_on boolean
)
  language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  return query
  with map as (
    select m.workspace_id, m.landing_node_id, ln.path as landing_path, m.floor, m.margin,
           (m.similarity and m.floor is not null and m.margin is not null
            and (p_model is null or m.tuned_model_id = p_model)) as similarity_on,
           (select c.id from nodes c
             where c.workspace_id = m.workspace_id and c.kind = 'folder' and c.deleted_at is null
               and c.visibility = 'workspace'
               and c.path = btrim(w.capture_folder, E' \t\r\n/')) as capture_id
      from folder_maps m
      join workspaces w on w.id = m.workspace_id
      join nodes ln on ln.workspace_id = m.workspace_id and ln.id = m.landing_node_id
                   and ln.kind = 'folder' and ln.deleted_at is null and ln.visibility = 'workspace'
     where m.workspace_id = (select app_workspace_id())
  ),
  open as (
    select * from map
     where case p_mode
             when 'named' then p_from is null or p_from = landing_node_id
             when 'captured' then p_from is not null and p_from = capture_id
             else false
           end
  ),
  entries as (
    select e.folder_node_id as folder_id, n.path,
           (p_repo is not null and p_repo = any (e.repos)) as repo_match,
           (b.hard or not coalesce(p.pickable, false)) as blocks,
           case when o.similarity_on and p_vector is not null
                     and e.folder_node_id <> o.landing_node_id
                     and e.folder_node_id is distinct from o.capture_id
                then case when not b.hard
                          then folder_score(p_vector, v.description_vec, v.centroid, false)
                          else coalesce(
                                 folder_score(p_vector, v.description_vec, v.centroid, true),
                                 1::real)
                     end
           end as score
      from open o
      join folder_map_entries e on e.workspace_id = o.workspace_id
      join nodes n on n.workspace_id = e.workspace_id and n.id = e.folder_node_id
                  and n.kind = 'folder' and n.deleted_at is null and n.visibility = 'workspace'
      -- One profile per entry. Its vectors count only under the save's model; whether the tuning
      -- lets similarity pick it is read whatever the model, so the loop's apply, which names none,
      -- reads the same blocks as the save it checks.
      left join folder_profiles p on p.workspace_id = e.workspace_id and p.entry_id = e.id
      cross join lateral (
        select case when p.model_id = p_model then p.description_vec end as description_vec,
               case when p.model_id = p_model then p.centroid end as centroid
      ) v
      -- Off by its own flag, or in a folder under a similarity-off entry, read from the folder's
      -- ancestors as they are now: a folder moved under such an entry after the tuning blocks
      -- from that moment (review B2). putFolderMap refuses such an entry with similarity on.
      cross join lateral (
        select not e.similarity or exists (
                 select 1 from folder_map_entries f
                  where f.workspace_id = e.workspace_id and not f.similarity
                    and f.folder_node_id = any (n.ancestors)) as hard
      ) b
  ),
  ranked as (
    select e.*,
           row_number() over (partition by (e.score is not null and not e.blocks)
                              order by e.score desc nulls last, e.folder_id) as place
      from entries e
  ),
  -- Every row a save can pick, the landing folder last, with whether it was asked about.
  picks as (
    select 'entry'::text as row_kind, r.folder_id as row_folder, r.path as row_path,
           r.repo_match as row_repo, r.blocks as row_blocks, r.score as row_score,
           (r.repo_match or (r.score is not null and not r.blocks and r.place = 1)
            or r.folder_id = any (p_check)) as asked
      from ranked r
    union all
    select 'landing'::text, o.landing_node_id, o.landing_path, false, false, null::real, true
      from open o
  )
  select x.row_kind, x.row_folder, x.row_path, x.row_repo, x.row_blocks, x.row_score,
         w.may_write,
         case when p_mode = 'captured' and w.may_write
              then may_feed(p_from, null, x.row_folder) end,
         o.floor, o.margin, o.similarity_on
    from picks x
   cross join open o
   cross join lateral (
     select case when x.asked then
                 case when p_mode = 'captured'
                      then coalesce(p_saver = any (writers_of(x.row_folder)), false)
                      else can_write(x.row_folder) end
            end as may_write) w;
end
$$;

revoke execute on function folder_route(uuid, text, text, uuid, halfvec, text, uuid[]) from public;
grant execute on function folder_route(uuid, text, text, uuid, halfvec, text, uuid[])
  to onebrain_app, onebrain_loop;

-- The workspaces the folder-profiles job walks: those with a map and an active key. It crosses
-- workspaces, so it is a definer function that does this one thing. Ids only.
create or replace function folder_map_workspaces() returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select m.workspace_id
    from folder_maps m
    join workspace_keys k on k.workspace_id = m.workspace_id and k.state = 'active'
   order by m.workspace_id
$$;

revoke execute on function folder_map_workspaces() from public;
grant execute on function folder_map_workspaces() to onebrain_worker;

-- A map line with an erased term masked (erasure/files.ts), written only while the row still
-- holds p_old, the ciphertext the job read, as erase_set_description does
-- (249-stier-erasure-files.sql): an admin's PUT folder-map in between is not overwritten. The
-- line's profile goes with it, so no vector of the old text is kept: until the folder-profiles
-- job embeds the masked line, a similarity-off folder blocks every pick, as one never embedded
-- does, and a similarity-on folder is not picked. The map's floor and margin go too, as an erased
-- memory's centroids take them (erasure/run.ts clearCentroids): they were tuned on the profile
-- that is gone, so similarity routes nothing until the job tunes again (reason `erased` while they
-- were set). The map's row is locked first, in the order the job and folder_map_put take it.
-- Answers whether it wrote.
create or replace function erase_set_map_line(
  p_erasure uuid, p_entry uuid, p_old bytea, p_description bytea
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  perform 1 from folder_maps m where m.workspace_id = app_workspace_id() for update;
  update folder_map_entries e set description_enc = p_description, described_at = now()
   where e.workspace_id = app_workspace_id() and e.id = p_entry and e.description_enc = p_old;
  if not found then
    return false;
  end if;
  delete from folder_profiles p
   where p.workspace_id = app_workspace_id() and p.entry_id = p_entry;
  update folder_maps m set floor = null, margin = null, tune_reason = 'erased'
   where m.workspace_id = app_workspace_id() and (m.floor is not null or m.margin is not null);
  return true;
end $$;
revoke execute on function erase_set_map_line(uuid, uuid, bytea, bytea) from public;
grant execute on function erase_set_map_line(uuid, uuid, bytea, bytea) to onebrain_worker;
