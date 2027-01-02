-- Task 158 (dream-merge-budget-and-erasure, D28): the dream time step (dream/steps/time.ts) shows
-- the model related memories, so a rewrite can copy a term an erasure is taking out of them after
-- the erasure's memory pass went past the rewrite's new id. Before it writes, the step checks the
-- rewrite against the terms of the loop workspace's erasures that have not ended. The loop role
-- has no privilege on erasures (110-stier-tables.sql), so this definer function hands it those
-- terms, encrypted, and holds each row for share until the step's transaction ends: the erasure's
-- end takes its row for update (finish, erasure/run.ts) and waits, so no erasure ends between the
-- check and the commit. Safe to run again.
create or replace function loop_erasure_terms()
returns table (id uuid, term_enc bytea)
language sql volatile security definer set search_path = public, pg_temp as $$
  select e.id, e.term_enc from erasures e
   where e.workspace_id = (select app_workspace_id())
     and e.state in ('queued', 'running') and e.term_enc is not null
   order by e.id
     for share
$$;

revoke execute on function loop_erasure_terms() from public;
grant execute on function loop_erasure_terms() to onebrain_loop;
