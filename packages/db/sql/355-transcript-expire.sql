-- Task 21 (cloud, DEV-20381): the daily transcript-expire job (expireTranscripts,
-- packages/domain/src/transcripts/expire.ts) removes a captured session's body once the
-- workspace's keep time has passed, only where the server has TRANSCRIPT_RETENTION=on. It keeps
-- the row, its summary, its extraction rows, every memory and every quote: it updates three
-- columns and deletes no row. Three functions and their grants; no table, column, index, policy
-- or trigger. onebrain_worker cannot read the loop's tables or write workspaces or source_items,
-- so each is a definer function. Safe to run again.

-- The workspaces the job runs in: a keep time set, an active key, no delete requested. The first
-- run with the switch on stamps transcript_expire_started_at, one of the three moments the 30-day
-- hold runs from; a later run leaves the stamp. Called as onebrain_worker outside any workspace
-- transaction, as purge_deleted_workspaces is (100-purge-deleted.sql). Ids only.
create or replace function transcript_expire_workspaces() returns setof uuid
language sql volatile security definer set search_path = public, pg_temp as $$
  with eligible as (
    select w.id
      from workspaces w
      join workspace_keys k on k.workspace_id = w.id and k.state = 'active'
     where w.transcript_retention_days is not null and w.delete_requested_at is null
  ), stamp as (
    update workspaces w set transcript_expire_started_at = now()
      from eligible e
     where w.id = e.id and w.transcript_expire_started_at is null
  )
  select e.id from eligible e order by e.id
$$;

-- Of the rows p_ids, in the transaction's workspace, the sessions whose body is due for removal,
-- whether each has its summary, and whether its body is in the store. The rule, in one place
-- (spec 7.3):
-- 1. It happened (occurred_at, else created_at) more than transcript_retention_days days ago.
-- 2. The 30-day hold is over. It runs from the latest of the row's created_at, the setting's last
--    change and the job's first run in the workspace.
-- 3. The loop has nothing left to do with it: the summary job is done with it (summary_at is
--    set, with or without a summary: an empty session gets none), no extraction of it is queued,
--    submitted or extracted, and it is not a session the tick is still to queue (the loop is on,
--    it was stored at or after loop_settings.enabled_at, and it has no extraction row). Or the
--    workspace's loop is off (no loop_settings row, or not enabled). Or 30 more days have passed
--    since 1 and 2 first both held; it then goes without its summary.
-- `summary` is whether summary_enc is set: what the source.expire event records. It tests
-- content_enc for null and never reads it. The window's rows are found by the (workspace_id, id)
-- index and each extraction check by extractions_source_ordinal_idx: no index of its own (task
-- graph decision 9).
create or replace function transcript_expire_due(p_ids uuid[])
returns table (id uuid, summary boolean, in_store boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.id, s.summary_enc is not null, s.content_blob is not null
    from source_items s
    join workspaces w on w.id = s.workspace_id
    left join loop_settings l on l.workspace_id = s.workspace_id
    cross join lateral (
      select coalesce(s.occurred_at, s.created_at)
               + make_interval(days => w.transcript_retention_days) as kept_until,
             greatest(s.created_at, w.transcript_retention_changed_at,
                      w.transcript_expire_started_at) + interval '30 days' as held_until
    ) t
   where s.workspace_id = app_workspace_id()
     and s.id = any (p_ids)
     and s.kind = 'session'
     and s.content_removed_at is null
     and (s.content_enc is not null or s.content_blob is not null)
     and w.transcript_retention_days is not null
     and w.transcript_expire_started_at is not null
     and t.kept_until < now()
     and t.held_until < now()
     and (not coalesce(l.enabled, false)
          or greatest(t.kept_until, t.held_until) + interval '30 days' < now()
          or (s.summary_at is not null
              and not exists (
                select 1 from extractions e
                 where e.workspace_id = s.workspace_id and e.source_item_id = s.id
                   and e.state in ('queued', 'submitted', 'extracted'))
              and not (coalesce(s.created_at >= l.enabled_at, false)
                       and not exists (
                         select 1 from extractions e
                          where e.workspace_id = s.workspace_id and e.source_item_id = s.id))))
$$;

-- Removes one session's body, in the transaction's workspace, when transcript_expire_due still
-- says it is due with the row locked: content_enc emptied, content_blob cleared, content_removed_at
-- stamped, and one source.expire audit event with { summary } as its detail, the transaction's
-- app.request_id and no person as actor (the nil uuid), as purge_deleted writes node.purge (the
-- worker's role writes no audit event itself). The key row is locked for share first, as every
-- worker write does, so a revoke waits for it. The row is locked for update, not for no key
-- update, because of queueOldSources (packages/domain/src/loop/old-sources.ts, run by
-- `onebrain admin loop run --sources-since`): it queues the first extraction of sessions stored
-- before the loop went on, which can be due, and its insert's foreign-key check locks the row for
-- key share, which conflicts with for update only. So this waits for that insert to commit and
-- then finds the row not due, or the insert waits for this. The tick's insert needs no lock: a
-- session the tick queues is held by the "tick still to queue" clause until that insert commits,
-- and by its queued extraction after.
-- Answers whether it removed the body, the blob it cleared (the caller deletes that object after
-- the commit; one it fails to delete has no row, and the transcripts sweep takes it) and whether
-- the row had its summary. It deletes no row, so nothing cascades; content_bytes keeps the size
-- the body had.
create or replace function transcript_expire(p_id uuid)
returns table (removed boolean, blob uuid, summary boolean)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_blob uuid;
  v_summary boolean;
begin
  removed := false;
  if (select k.state from workspace_keys k where k.workspace_id = v_ws for share)
     is distinct from 'active' then
    return next;
    return;
  end if;
  select s.content_blob into v_blob
    from source_items s
   where s.workspace_id = v_ws and s.id = p_id
     for update;
  if not found then
    return next;
    return;
  end if;
  select d.summary into v_summary from transcript_expire_due(array[p_id]) d;
  if not found then
    return next;
    return;
  end if;
  update source_items s
     set content_enc = null, content_blob = null, content_removed_at = now()
   where s.workspace_id = v_ws and s.id = p_id;
  insert into audit_events
    (workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
     request_id, detail)
  values (
    v_ws,
    coalesce(app_principal_id(), '00000000-0000-0000-0000-000000000000'::uuid),
    null,
    'source.expire',
    'source',
    p_id,
    coalesce(nullif(current_setting('app.request_id', true), ''), 'sql'),
    jsonb_build_object('summary', v_summary));
  removed := true;
  blob := v_blob;
  summary := v_summary;
  return next;
end $$;

revoke execute on function transcript_expire_workspaces(), transcript_expire_due(uuid[]),
  transcript_expire(uuid) from public;
-- The transcript-expire job, as onebrain_worker: the list outside any workspace, the rest inside
-- withWorkspaceWorker.
grant execute on function transcript_expire_workspaces(), transcript_expire_due(uuid[]),
  transcript_expire(uuid) to onebrain_worker;
