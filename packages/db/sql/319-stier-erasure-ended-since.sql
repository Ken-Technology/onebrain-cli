-- S-tier task 204 (D28): an erasure that ends between a loop draft's read and its write. Task 200
-- refuses a loop proposal that holds the term of an erasure not yet ended (loop_erasure_terms,
-- 312-stier-erasure-terms.sql). Once one ends its term is gone (finish_erasure, 248-stier-
-- erasure.sql), so a draft whose model read the file or the memories before the erasure masked
-- them could still write the term back, most likely a batch result collected after a short
-- erasure. The draft carries the database's time before it read (databaseNow, packages/domain/src/
-- loop/erasure-terms.ts: runDraft takes it, and the batch job's submit stores it with the item),
-- and createLoopImprovement refuses it when an erasure of the workspace ended after that time: the
-- job is drafted again from the masked text. The loop role has no privilege on erasures
-- (110-stier-tables.sql), so this definer function answers that one boolean for the loop's
-- workspace. Safe to run again.
create or replace function loop_erasure_ended_since(p_since timestamptz)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from erasures e
     where e.workspace_id = (select app_workspace_id()) and e.finished_at > p_since)
$$;

revoke execute on function loop_erasure_ended_since(timestamptz) from public;
grant execute on function loop_erasure_ended_since(timestamptz) to onebrain_loop;
