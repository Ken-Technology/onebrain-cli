-- The audit log is append-only and hash-chained per workspace. audit_canonical is the one
-- definition of what a row's hash covers: the trigger below and the verify function both call it.
create or replace function audit_canonical(e audit_events) returns text language sql stable as $$
  select concat_ws(E'\n',
    e.id::text,
    e.workspace_id::text,
    e.seq::text,
    to_char(e.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    e.actor_principal_id::text,
    coalesce(e.on_behalf_of::text, ''),
    e.action,
    e.resource_kind,
    coalesce(e.resource_id::text, ''),
    e.request_id,
    e.outcome,
    e.detail::text)
$$;

-- Definer, so it reads the true last row whatever the caller's policies show. The advisory lock
-- serializes writers of one workspace, so each one reads the row the previous one committed.
create or replace function audit_events_chain() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  last_seq bigint;
  last_hash text;
begin
  perform pg_advisory_xact_lock(hashtextextended('audit:' || new.workspace_id::text, 0));
  select seq, hash into last_seq, last_hash
    from audit_events where workspace_id = new.workspace_id order by seq desc limit 1;
  new.seq := coalesce(last_seq, 0) + 1;
  new.prev_hash := coalesce(last_hash, '');
  new.hash := encode(sha256(convert_to(new.prev_hash || audit_canonical(new), 'UTF8')), 'hex');
  return new;
end $$;

select onebrain_deploy.trigger('audit_events', 'audit_events_chain', $ddl$
create trigger audit_events_chain before insert on audit_events
  for each row execute function audit_events_chain()
$ddl$);

-- A trigger runs without its caller holding execute. audit_verify (task 16) runs as its caller, so
-- 40-audit-verify.sql grants audit_canonical to the app roles.
revoke execute on function audit_canonical(audit_events), audit_events_chain() from public;

revoke update, delete, truncate on audit_events from onebrain_app, onebrain_worker;
