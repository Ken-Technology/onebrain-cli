-- S-tier memory (DEV-14555): what a delete and a key revoke take with them. Safe to run again.
--
-- memory_links and dream_runs point at their memories and their folder with foreign keys, and all
-- seven tables at their workspace, so those rows go by cascade. usage_events, item_usage and
-- quality_samples name an item by id with no foreign key (a memory, a file, a skill or an
-- improvement), so nothing removed their rows when the item was deleted for good. The triggers
-- below do, for every way an item is deleted: purge_deleted (104-deleted.sql), a source delete,
-- delete_workspace (41-lifecycle.sql) and any later one. That is why those functions are not
-- defined a second time here.
--
-- One trigger a statement, not a row: it reads the deleted rows from the statement's transition
-- table ("gone") and deletes by the three tables' (workspace_id, item_kind, item_id) keys. The
-- function runs as the owner, because the role that deletes (the worker through purge_deleted,
-- the API role through delete_workspace) holds no delete on these tables. Its argument is the
-- item kinds a row of the trigger's table can be: a node is a file or a skill.
create or replace function stier_forget_items() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_kinds text[] := string_to_array(tg_argv[0], ',');
begin
  delete from item_usage u using gone g
   where u.workspace_id = g.workspace_id and u.item_kind = any (v_kinds) and u.item_id = g.id;
  delete from usage_events e using gone g
   where e.workspace_id = g.workspace_id and e.item_kind = any (v_kinds) and e.item_id = g.id;
  delete from quality_samples q using gone g
   where q.workspace_id = g.workspace_id and q.item_kind = any (v_kinds) and q.item_id = g.id;
  return null;
end $$;

revoke execute on function stier_forget_items() from public;

select onebrain_deploy.trigger('memories', 'memories_stier_forget', $ddl$
create trigger memories_stier_forget after delete on memories
  referencing old table as gone
  for each statement execute function stier_forget_items('memory')
$ddl$);
select onebrain_deploy.trigger('nodes', 'nodes_stier_forget', $ddl$
create trigger nodes_stier_forget after delete on nodes
  referencing old table as gone
  for each statement execute function stier_forget_items('file,skill')
$ddl$);
select onebrain_deploy.trigger('improvements', 'improvements_stier_forget', $ddl$
create trigger improvements_stier_forget after delete on improvements
  referencing old table as gone
  for each statement execute function stier_forget_items('improvement')
$ddl$);

-- delete_loop_data as 76-loop-lifecycle.sql made it, with one change. This file runs after that
-- one and replaces the function; everything 76 says about it still holds.
--
-- The change: an erasure that has not ended can never run once the key is revoked (its term is
-- encrypted with that key, and so is everything it would search). It is marked failed and its
-- term is dropped, so no encrypted copy of a name or an email outlives the revoke. The other new
-- tables hold ids and numbers only and stay, like memory_targets and model_usage.
create or replace function delete_loop_data(p_workspace uuid)
returns table (deleted_evidence integer, deleted_extractions integer, failed_batches integer)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  if not exists (
    select 1 from workspace_keys k where k.workspace_id = p_workspace and k.state = 'revoked'
  ) then
    raise exception 'the workspace key is not revoked' using errcode = 'OB403';
  end if;
  delete from memory_evidence e where e.workspace_id = p_workspace;
  get diagnostics deleted_evidence = row_count;
  delete from extractions x where x.workspace_id = p_workspace;
  get diagnostics deleted_extractions = row_count;
  delete from forgotten_memories f where f.workspace_id = p_workspace;
  delete from loop_orphans o where o.workspace_id = p_workspace;
  update loop_batches b
     set state = 'failed', finished_at = coalesce(b.finished_at, now())
   where b.workspace_id = p_workspace and b.state = 'submitted';
  get diagnostics failed_batches = row_count;
  update loop_settings s
     set enabled = false, key_enc = null, updated_at = now()
   where s.workspace_id = p_workspace;
  update erasures r
     set state = 'failed', term_enc = null, finished_at = now()
   where r.workspace_id = p_workspace and r.state in ('queued', 'running');
  return next;
end $$;

revoke execute on function delete_loop_data(uuid) from public;
grant execute on function delete_loop_data(uuid) to onebrain_worker;
