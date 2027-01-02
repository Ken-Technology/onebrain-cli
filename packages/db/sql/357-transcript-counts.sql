-- Cloud task 23 (DEV-20381): GET loop/status's transcripts. Safe to run again.
--
-- Counts only, over the workspace's sessions whose body is still kept, private ones included; no
-- row, no id, no text, for a workspace admin who is a person (loop_gate_counts' rule, 207).
-- due_in_30_days: the body may go within 30 days by the keep time's dates (spec 7.3, conditions 1
--   and 2): the session is older than transcript_retention_days, and the 30-day hold is over. The
--   hold runs from the latest of: the row was stored, the setting was last changed, and the expire
--   job first ran for the workspace (now, when it has not run yet). None with a null keep time.
--   Condition 3 can only keep a body 30 days longer, so it is left out: this count is for an
--   operator and may differ from what the transcript-expire job removes by that condition.
-- waiting_for_summary: a session with no summary_at whose folder is not deleted: what the tick
--   may still send to loop-summarize.
-- never_read: a due session with no extraction row. The loop never read it, and no memory will be
--   drawn from it once it goes: `onebrain admin loop run --sources-since` reads it first.
-- The sessions are read through the (workspace_id, kind) prefix of source_items_hash_unique: no
-- index of its own (cloud decision 9), and the API calls it only where TRANSCRIPT_RETENTION is on.
create or replace function loop_transcript_counts()
returns table (due_in_30_days integer, waiting_for_summary integer, never_read integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws constant uuid := app_workspace_id();
  v_days integer;
  v_changed timestamptz;
  v_started timestamptz;
begin
  if not is_workspace_admin() then
    raise exception 'only a workspace admin reads the loop status' using errcode = 'OB403';
  end if;
  select w.transcript_retention_days, w.transcript_retention_changed_at, w.transcript_expire_started_at
    into v_days, v_changed, v_started
    from workspaces w where w.id = v_ws;
  return query
  with kept as (
    select s.id, s.summary_at,
           (s.folder_node_id is null or exists (
              select 1 from nodes f
               where f.workspace_id = v_ws and f.id = s.folder_node_id and f.deleted_at is null)) as live,
           -- greatest() passes over a null: a setting never changed holds nothing.
           v_days is not null and greatest(
             coalesce(s.occurred_at, s.created_at) + make_interval(days => v_days),
             s.created_at + interval '30 days',
             v_changed + interval '30 days',
             coalesce(v_started, now()) + interval '30 days'
           ) <= now() + interval '30 days' as due
      from source_items s
     where s.workspace_id = v_ws and s.kind = 'session' and s.content_removed_at is null
  )
  select (count(*) filter (where k.due))::integer,
         (count(*) filter (where k.summary_at is null and k.live))::integer,
         (count(*) filter (where k.due and not exists (
            select 1 from extractions e where e.workspace_id = v_ws and e.source_item_id = k.id)))::integer
    from kept k;
end $$;

revoke execute on function loop_transcript_counts() from public;
grant execute on function loop_transcript_counts() to onebrain_app;
