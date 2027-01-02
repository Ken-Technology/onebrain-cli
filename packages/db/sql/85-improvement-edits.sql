-- Task 29 (loop): the edits a loop proposal applied to its file, kept so the tick can rebuild a
-- stale proposal against the file's new version with no model call (packages/domain/src/loop/
-- tick/rebase.ts). Safe to run again.
--
-- improvements.edits_enc holds the encrypted JSON array of the edits applyEdits applied
-- (propose/edits.ts), in order, in the Edit shape of prompts/draft.ts, after the redaction and
-- link-mark rules. Encrypted like every *_enc column, under the label 'improvements.edits_enc'.
-- Null for a proposal that is not the loop's edit of an existing file (a new file, a new skill, a
-- person's proposal) and for every proposal made before this file: such a proposal is never
-- rebased.
--
-- The column is added here and not in a Drizzle migration: the loop's tables and columns come
-- from its first task's migration only, so packages/db/src/schema.ts does not know this column
-- and code reads and writes it by name.
--
-- No grant and no policy, on purpose. onebrain_loop holds select, insert, update on the whole
-- table (71-loop-role.sql), onebrain_app and onebrain_worker hold it by 0000's default
-- privileges, and a table privilege covers a column added later. Rows stay walled by
-- improvements_loop (71), improvements_app (32-access-fast.sql and later files) and the worker's
-- policy (47). No function is added, so nothing here is executable by anyone.
--
-- Guarded, like the constraints of 70-loop-tables.sql: a plain "add column if not exists" would
-- take the table's exclusive lock on every migrate, also when there is nothing to add.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'improvements'
                    and column_name = 'edits_enc') then
    alter table improvements add column edits_enc bytea;
  end if;
end $$;
