-- Skill names are unique per workspace (core is stricter than the Agent Skills format).
select onebrain_deploy.index($ddl$
create unique index if not exists nodes_skill_name_unique
  on nodes (workspace_id, name) where kind = 'skill' and deleted_at is null
$ddl$);
