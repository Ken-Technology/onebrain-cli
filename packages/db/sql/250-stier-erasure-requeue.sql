-- Task 101 (erasure-requeue): the erasures whose job is gone. requestErasure sends the job after
-- its commit (erasure/request.ts), so a worker restart in between, or a queue row lost, leaves the
-- erasure queued with nothing to run it; a worker killed during the job's last attempt leaves it
-- running. The 15-minute sweep (chunks/sweep.ts, requeueErasures in erasure/run.ts) calls this
-- as onebrain_worker and sends each one's job again, or ends it failed through finish_erasure
-- (248-stier-erasure.sql). Listed: each erasure still queued or running, asked for 15 minutes ago
-- or more, with no erasure job waiting, retrying or running in pg-boss, so a job that only waits
-- behind others, or one pg-boss will retry, is never doubled, and a sweep that queues itself
-- again at once finds the job it just sent. `overdue` (task 143): its job was sent again three
-- times already (erasures.resends), so it ends failed; for every other row listed this adds one
-- to `resends`, as the caller sends its job again. Counted, not timed: an erasure no sweep saw
-- for an hour, or one whose resent jobs workers killed during deploys, still gets its three
-- resends. A row a concurrent call of this function holds is skipped, not counted twice. Ids only.
-- pgboss.job is onebrain_owner's (installQueues); plpgsql, which resolves it only when it runs,
-- because the sql/ files run before the queues exist on a new database. Safe to run again.

create or replace function requeue_erasures()
returns table (workspace_id uuid, erasure_id uuid, overdue boolean)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  return query
  with lost as (
    select e.workspace_id as ws, e.id as erasure, e.created_at as asked, e.resends >= 3 as late
      from erasures e
     where e.state in ('queued', 'running')
       and e.created_at <= now() - interval '15 minutes'
       and not exists (
         select 1 from pgboss.job j
          where j.name = 'erasure' and j.state in ('created', 'retry', 'active')
            and j.data ->> 'erasureId' = e.id::text)
       for update of e skip locked
  ), counted as (
    update erasures e set resends = e.resends + 1
      from lost
     where e.id = lost.erasure and not lost.late
  )
  select lost.ws, lost.erasure, lost.late from lost order by lost.asked, lost.erasure;
end $$;

revoke execute on function requeue_erasures() from public;
grant execute on function requeue_erasures() to onebrain_worker;
