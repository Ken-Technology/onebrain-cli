-- Which embedding provider a workspace uses (task 28). No row: local, nothing to re-embed.
-- model_id is what the workspace's chunk_embeddings rows carry, or are being re-embedded to while
-- reindexing is true. api_key_enc is the workspace's own key, encrypted with the workspace key.
create table if not exists embedding_settings (
  workspace_id uuid primary key references workspaces (id) on delete cascade,
  provider text not null constraint embedding_settings_provider_check check (provider in ('local', 'remote')),
  endpoint text,
  model text,
  api_key_enc bytea,
  model_id text not null,
  reindexing boolean not null default false,
  updated_at timestamptz not null default now(),
  constraint embedding_settings_remote_check check (
    (provider = 'local' and endpoint is null and model is null and api_key_enc is null)
    or (provider = 'remote' and endpoint is not null and model is not null))
);

select onebrain_deploy.row_security('embedding_settings');

-- Admins only: the row names the endpoint and holds the key. is_workspace_admin() checks the caller
-- itself, and agents are never members, so no agent key passes.
select onebrain_deploy.policy('embedding_settings', 'embedding_settings_app', $ddl$
create policy embedding_settings_app on embedding_settings for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select is_workspace_admin()))
  with check (workspace_id = (select app_workspace_id()) and (select is_workspace_admin()))
$ddl$);

-- The worker reads the row to embed and clears reindexing when a re-embed ends.
select onebrain_deploy.policy('embedding_settings', 'embedding_settings_worker', $ddl$
create policy embedding_settings_worker on embedding_settings for all to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);

-- The default privileges grant both roles all four. Nobody deletes a row (local is a row too), and
-- the worker never creates one.
revoke delete, truncate on embedding_settings from onebrain_app, onebrain_worker;
revoke insert on embedding_settings from onebrain_worker;

-- Workspaces whose re-embed has not finished and whose key is active: the 15-minute sweep
-- continues each one. Ids only.
create or replace function reembed_pending()
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.workspace_id
  from embedding_settings s
  join workspace_keys k on k.workspace_id = s.workspace_id and k.state = 'active'
  where s.reindexing
$$;
revoke execute on function reembed_pending() from public;
grant execute on function reembed_pending() to onebrain_worker;
