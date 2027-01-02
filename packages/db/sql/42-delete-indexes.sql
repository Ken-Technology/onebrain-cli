-- An index on the child columns of every foreign key, so a delete that cascades, sets null or
-- checks a reference looks rows up instead of scanning the child table once per deleted parent
-- row. Without them delete_workspace on a large workspace never finishes: every deleted memory and
-- source item scans memories for supersedes_id and source_item_id. A key (workspace_id, x_id)
-- that already has an index starting with x_id is covered, since ids are unique on their own
-- (chunk_embeddings (chunk_id, model_id), file_versions (node_id, version)). Columns that are
-- mostly null get a partial index: a lookup by value never needs the null rows.
-- packages/db/test/migrate.test.ts checks that no foreign key is left out. Safe to run again.

-- The cascades from nodes, and from source_items and memories into memories.
select onebrain_deploy.index($ddl$
create index if not exists chunks_node_idx on chunks (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists chunk_embeddings_node_idx on chunk_embeddings (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists memories_folder_idx on memories (workspace_id, folder_node_id)
  where folder_node_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists memories_source_item_idx on memories (workspace_id, source_item_id)
  where source_item_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists memories_supersedes_idx on memories (workspace_id, supersedes_id)
  where supersedes_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists source_items_folder_idx on source_items (workspace_id, folder_node_id)
  where folder_node_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists file_versions_node_idx on file_versions (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists skill_versions_node_idx on skill_versions (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists improvements_node_idx on improvements (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists grants_node_idx on grants (workspace_id, node_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists group_members_group_idx on group_members (workspace_id, group_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists agent_keys_agent_idx on agent_keys (workspace_id, agent_principal_id)
$ddl$);

-- References to a principal, checked when an agent goes with its workspace.
select onebrain_deploy.index($ddl$
create index if not exists nodes_owner_idx on nodes (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists memories_owner_idx on memories (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists source_items_owner_idx on source_items (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists chunks_owner_idx on chunks (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists chunk_embeddings_owner_idx on chunk_embeddings (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists principals_owner_idx on principals (owner_principal_id)
  where owner_principal_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists principals_current_workspace_idx on principals (current_workspace_id)
  where current_workspace_id is not null
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists group_members_principal_idx on group_members (principal_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists workspace_members_principal_idx on workspace_members (principal_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists organization_members_principal_idx
  on organization_members (principal_id)
$ddl$);
select onebrain_deploy.index($ddl$
create index if not exists workspaces_organization_idx on workspaces (organization_id)
$ddl$);
