-- Foreign keys Drizzle cannot write: both stay inside one workspace like every other child key
-- (see sameWorkspace in packages/db/src/schema.ts), and a delete nulls only the id column, since
-- workspace_id is not null. Added once; a later run finds them by name and leaves them.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'memories_supersedes_fk') then
    alter table memories add constraint memories_supersedes_fk
      foreign key (workspace_id, supersedes_id) references memories (workspace_id, id)
      on delete set null (supersedes_id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'memories_source_item_fk') then
    alter table memories add constraint memories_source_item_fk
      foreign key (workspace_id, source_item_id) references source_items (workspace_id, id)
      on delete set null (source_item_id);
  end if;
end $$;
