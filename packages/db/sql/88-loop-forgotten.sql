-- Task 33 (loop): a memory a person forgot is not learned again from a rephrased sentence (spec,
-- "Additions of 14 Nov", 6). Safe to run again.
--
-- Core's forget (packages/domain/src/memories/forget.ts) keeps the memory row, retired, with its
-- encrypted text, and the chunk job it queues after the commit drops the memory's chunk and that
-- chunk's vectors (packages/domain/src/chunks/index-owner.ts). Merge compares by vector, so the
-- vector has to outlive that job. This table keeps it and nothing else of the memory: no text. The
-- place (folder or private owner) and the dedupe key are copied from the memory row at the forget
-- (99-loop-forget-outlives-memory.sql), so the forget outlives that row too. Only SQL reads this
-- table, so it is not in packages/db/src/schema.ts, like embedding_settings
-- (60-embedding-settings.sql).
create table if not exists forgotten_memories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  memory_id uuid not null,
  model_id text not null,
  embedding halfvec(1024) not null,
  -- When the person forgot it: the trigger below runs in the forget's own transaction.
  created_at timestamptz not null default now(),
  constraint forgotten_memories_workspace_id_unique unique (workspace_id, id),
  constraint forgotten_memories_memory_model_unique unique (memory_id, model_id),
  -- Dropped again by 99-loop-forget-outlives-memory.sql: the vector outlives the memory's row.
  constraint forgotten_memories_memory_fk foreign key (workspace_id, memory_id)
    references memories (workspace_id, id) on delete cascade
);

select onebrain_deploy.row_security('forgotten_memories');

-- 0000's default privileges gave onebrain_app and onebrain_worker all four; neither reads or writes
-- a forgotten vector. The trigger below writes as the owner, merge reads as onebrain_loop
-- (packages/domain/src/loop/forgotten.ts), and the key-revoke purge deletes through
-- delete_loop_data (76-loop-lifecycle.sql), also as the owner.
revoke all on forgotten_memories from onebrain_app, onebrain_worker, onebrain_loop;
grant select on forgotten_memories to onebrain_loop;

select onebrain_deploy.policy('forgotten_memories', 'forgotten_memories_loop', $ddl$
create policy forgotten_memories_loop on forgotten_memories for select to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
$ddl$);

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). The API role holds no
-- privilege here, and this policy admits no row: no route shows a forgotten vector.
select onebrain_deploy.policy('forgotten_memories', 'forgotten_memories_app', $ddl$
create policy forgotten_memories_app on forgotten_memories for select to onebrain_app
  using (false)
$ddl$);

-- Only a person's decision sticks. Core's forget is the one write that retires a live memory as a
-- person (app_principal_id() a principal of kind user). The loop retires as its one-brain agent (a
-- corrects label, task 28; a deleted source deletes its orphans instead, 83-loop-orphans.sql), an
-- agent key acts as an agent, and a worker job sets no principal: none of them is kept. A memory with no vector at that moment (its chunk
-- job has not run, or the embedder refused its text) keeps nothing either. Every model's vector of
-- the memory's one chunk is kept, so a forget made during a re-embed keeps both.
create or replace function keep_forgotten_vector() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (
    select 1 from principals p where p.id = app_principal_id() and p.kind = 'user'
  ) then
    return null;
  end if;
  insert into forgotten_memories (workspace_id, memory_id, model_id, embedding)
  select e.workspace_id, new.id, e.model_id, e.embedding
    from chunks c
    join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
   where c.workspace_id = new.workspace_id and c.owner_kind = 'memory' and c.owner_id = new.id
     and e.embedding is not null
  on conflict (memory_id, model_id) do nothing;
  return null;
end $$;

select onebrain_deploy.trigger('memories', 'memories_keep_forgotten', $ddl$
create trigger memories_keep_forgotten after update of status on memories
  for each row when (old.status in ('unreviewed', 'accepted') and new.status = 'retired')
  execute function keep_forgotten_vector()
$ddl$);

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function keep_forgotten_vector() from public;
