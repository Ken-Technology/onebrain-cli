-- S-tier task 73 (DEV-15052): the chunk job takes the node rows before the chunks.
--
-- purge_deleted() (104-deleted.sql) locks the nodes it purges for update, then deletes the chunks
-- under them, whose cascade reaches their embeddings. The chunk job (clearChunks in
-- packages/domain/src/chunks/index-owner.ts) deleted the embeddings first and the chunks second,
-- so a chunk job on an owner the purge was taking could hold an embedding the purge's cascade
-- waited for while it waited for a chunk the purge held, and Postgres ended one with a deadlock
-- (40P01). The chunk job now calls lock_chunk_nodes() first, with the nodes its delete reaches and
-- the owner's own, so it waits for the purge's commit or the purge waits for its commit.
--
-- Key share, in id order as the purge takes them: it waits only for a delete of the row or a
-- change of its key, so writes and soft deletes of the node go on. Only the current workspace's
-- rows. A definer function, because a row lock needs an update right the worker does not have on
-- nodes (47-worker-policies.sql). Safe to run again.

create or replace function lock_chunk_nodes(p_nodes uuid[]) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform 1 from nodes n
    where n.workspace_id = app_workspace_id() and n.id = any (p_nodes)
    order by n.id
    for key share;
end $$;

revoke execute on function lock_chunk_nodes(uuid[]) from public;
grant execute on function lock_chunk_nodes(uuid[]) to onebrain_worker;
