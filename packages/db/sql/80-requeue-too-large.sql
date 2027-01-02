-- Task 09. While the loop read a source as one window (task 04), a source longer than 400,000
-- characters was set skipped with error_kind 'too_large' and never sent. Windows read a source of
-- any length, so those rows are queued again: row 0 becomes window 0, and its first read adds a
-- row for each further window. Nothing sets 'too_large' any more, so from the second run on this
-- changes no row. The join reaches extractions through its (workspace_id, state) index, one
-- workspace with the loop at a time. Safe to run again.
update extractions e
set state = 'queued', error_kind = null, updated_at = now()
from loop_settings l
where e.workspace_id = l.workspace_id
  and e.state = 'skipped'
  and e.error_kind = 'too_large';
