-- Task 16: verifying the audit chain. Safe to run again.

-- audit_verify runs as its caller, so the caller needs audit_canonical too. 03-audit.sql
-- revokes it from public; it only formats the row it is given.
grant execute on function audit_canonical(audit_events) to onebrain_app, onebrain_worker;

-- Recomputes one workspace's chain with the same audit_canonical() the audit_events_chain
-- trigger uses. Returns null when the chain holds, else the first seq that does not match.
-- Security invoker: row-level security keeps the app roles to app.workspace_id.
create or replace function audit_verify(p_workspace uuid)
returns bigint
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  r audit_events;
  expected_seq bigint := 1;
  expected_prev text := '';
begin
  for r in select * from audit_events where workspace_id = p_workspace order by seq loop
    if r.seq <> expected_seq
      or r.prev_hash is distinct from expected_prev
      or r.hash is distinct from
        encode(sha256(convert_to(r.prev_hash || audit_canonical(r), 'UTF8')), 'hex')
    then
      return r.seq;
    end if;
    expected_seq := r.seq + 1;
    expected_prev := r.hash;
  end loop;
  return null;
end;
$$;

revoke all on function audit_verify(uuid) from public;
grant execute on function audit_verify(uuid) to onebrain_app, onebrain_worker;

-- Each workspace's last seq and hash, for the daily anchor job. It crosses workspaces, so it
-- is a definer function that does this one thing, callable by the worker only. One lookup per
-- workspace through audit_events_seq_unique: a distinct on over the whole log sorted every event
-- once a day (DEV-17159: seconds, and a sort that spills to disk, on a log of millions of events). A workspace with no
-- event has no head, as before.
create or replace function audit_heads()
returns table (workspace_id uuid, seq bigint, hash text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select w.id, l.seq, l.hash
  from workspaces w
  cross join lateral (
    select e.seq, e.hash from audit_events e
    where e.workspace_id = w.id
    order by e.seq desc
    limit 1
  ) l
$$;

revoke all on function audit_heads() from public;
grant execute on function audit_heads() to onebrain_worker;
