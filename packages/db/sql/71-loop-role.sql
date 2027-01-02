-- onebrain_loop: the role the loop's jobs log in as (DATABASE_LOOP_URL, withLoop in
-- packages/db/src/client.ts). It owns nothing and cannot bypass row-level security. Its policies
-- are the workspace wall alone, because a loop job acts for the system, not for a person: inside a
-- workspace it reads every folder and every private memory. So it is kept away from everything that
-- says who may see what (members, groups, grants, agent keys, and the audit log, which it writes
-- and never reads: 96-loop-audit-insert.sql), but for the access rules: it checks memories against
-- them, so it reads access_rules, which it never changes, and memory_access, where it only counts
-- its tries, and writes access_rule_hits (370-memory-only-tables.sql). It deletes nothing but its
-- own rows of memory_links (110-stier-tables.sql) and access_rule_hits, and it never changes a
-- version. The worker's role stays read-only (47-worker-policies.sql). Safe to run again.

-- Start from nothing, so a privilege this file no longer names is gone after the next migrate. The
-- role is in no default privilege (0000_roles_and_extensions.sql) and has nothing on pgboss.
revoke all on all tables in schema public from onebrain_loop;

grant select, insert, update on memories, improvements, nodes,
  memory_targets, extractions, loop_batches to onebrain_loop;
-- A quote is written once and never changed: memory_id decides who reads it (70-loop-tables.sql),
-- so the loop may add evidence and may not move or rewrite it.
grant select, insert on memory_evidence to onebrain_loop;
-- Versions are immutable and the audit log and the usage log are append-only. The select on
-- audit_events is taken back by 96-loop-audit-insert.sql, later in the same transaction.
grant select, insert on file_versions, skill_versions, audit_events, model_usage to onebrain_loop;
-- embedding_settings stays readable: the target search and the clusters read the workspace's
-- model id and its re-embed flag in their own transaction (tasks 11 and 13).
grant select on source_items, chunks, chunk_embeddings, embedding_settings, workspace_keys,
  principals, workspaces, loop_settings to onebrain_loop;
-- The cap check sets and clears why the loop is paused, a call that met endpoint trouble says when,
-- and the check of the access rules since when its model is down. An admin's save changes the rest.
grant update (paused_reason, endpoint_failed_at, access_down_since, updated_at) on loop_settings
  to onebrain_loop;

do $$
declare
  t text;
  wall constant text := 'workspace_id = (select app_workspace_id())';
begin
  foreach t in array array['memories', 'improvements', 'nodes', 'file_versions', 'skill_versions'] loop
    perform onebrain_deploy.policy(t, t || '_loop', format('create policy %I on %I for all to onebrain_loop using (%s) with check (%s)', t || '_loop', t, wall, wall));
  end loop;
  foreach t in array array[
    'source_items', 'chunks', 'chunk_embeddings', 'embedding_settings', 'workspace_keys'
  ] loop
    perform onebrain_deploy.policy(t, t || '_loop', format('create policy %I on %I for select to onebrain_loop using (%s)', t || '_loop', t, wall));
  end loop;
end $$;

-- An audit event of the loop names the agent withLoop set as its actor, and nobody else.
select onebrain_deploy.policy('audit_events', 'audit_events_loop', $ddl$
create policy audit_events_loop on audit_events for all to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id())
              and actor_principal_id = (select app_principal_id()))
$ddl$);

-- The current workspace's row, and its agents (the loop's own among them). People are not agents
-- of a workspace, so no name or email of a person is readable here.
select onebrain_deploy.policy('workspaces', 'workspaces_loop', $ddl$
create policy workspaces_loop on workspaces for select to onebrain_loop
  using (id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('principals', 'principals_loop', $ddl$
create policy principals_loop on principals for select to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
$ddl$);

-- What the policies above and core's helpers call under this connection: the scope functions
-- (01-settings.sql), the key lock the encryption path takes before a write (47-worker-policies.sql),
-- and a folder's review or direct policy (31-review-policy.sql). The audit trigger is a definer
-- function and needs no grant. 72 and later files grant the loop's own functions.
grant execute on function app_workspace_id(), app_principal_id(), app_acts_as(),
  lock_workspace_key(), effective_write_policy(uuid) to onebrain_loop;

-- The loop's update on memories, nodes and improvements is table-wide, so a later task can set a
-- status or a version without a new grant here. What it must never change is where a row sits and
-- who may see it: a bug in loop code could otherwise move a private memory into a shared folder,
-- open a restricted folder, soft-delete a node or publish a private proposal. Core's guards act for
-- onebrain_app only, so these three act for onebrain_loop, and refuse a change to the place and
-- access columns. Every other column is free. A definer function runs as its owner and is not held by
-- this: sharing a private proposal stays the person's own act (78-private-improvements.sql).
--
-- A memory's source, its author and on whose behalf it was written never change either, and there
-- the API is held to the same (DEV-32609): whom the memory came from follows from these
-- (memory_came_from, 371-access-keys.sql), and an unsure memory shows to that person alone, so an
-- editor who could write them would take a colleague's memory for themselves. The API sets them once,
-- when it saves. Deleting a source still nulls source_item_id: a foreign key's own update runs as
-- the table's owner.
create or replace function loop_keep_memory_place() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_loop'
     and (new.workspace_id is distinct from old.workspace_id
          or new.folder_node_id is distinct from old.folder_node_id
          or new.owner_principal_id is distinct from old.owner_principal_id) then
    raise exception 'the loop never moves a memory' using errcode = 'OB403';
  end if;
  if current_user in ('onebrain_loop', 'onebrain_app')
     and (new.source_item_id is distinct from old.source_item_id
          or new.author_principal_id is distinct from old.author_principal_id
          or new.on_behalf_of is distinct from old.on_behalf_of) then
    raise exception 'whom a memory came from never changes' using errcode = 'OB403';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('memories', 'memories_loop_place', $ddl$
create trigger memories_loop_place before update on memories
  for each row execute function loop_keep_memory_place()
$ddl$);

-- The columns core's nodes_guard_flags keeps for the API role (30-access.sql), and the workspace,
-- the private owner and the soft delete.
create or replace function loop_keep_node_place() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_loop'
     and (new.workspace_id is distinct from old.workspace_id
          or new.parent_id is distinct from old.parent_id
          or new.ancestors is distinct from old.ancestors
          or new.path is distinct from old.path
          or new.access is distinct from old.access
          or new.write_policy is distinct from old.write_policy
          or new.visibility is distinct from old.visibility
          or new.owner_principal_id is distinct from old.owner_principal_id
          or new.deleted_at is distinct from old.deleted_at) then
    raise exception 'the loop never moves, opens or deletes a node' using errcode = 'OB403';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('nodes', 'nodes_loop_place', $ddl$
create trigger nodes_loop_place before update on nodes
  for each row execute function loop_keep_node_place()
$ddl$);

-- private_to and shared_by say who sees a proposal and whose private memories may be its evidence;
-- node_id says whose readers it is shown to.
create or replace function loop_keep_improvement_place() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_loop'
     and (new.workspace_id is distinct from old.workspace_id
          or new.node_id is distinct from old.node_id
          or new.private_to is distinct from old.private_to
          or new.shared_by is distinct from old.shared_by) then
    raise exception 'the loop never moves or shares a proposal' using errcode = 'OB403';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('improvements', 'improvements_loop_place', $ddl$
create trigger improvements_loop_place before update on improvements
  for each row execute function loop_keep_improvement_place()
$ddl$);

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function loop_keep_memory_place(), loop_keep_node_place(),
  loop_keep_improvement_place() from public;
