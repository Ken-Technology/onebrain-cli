-- nodes is vacuumed after 100 changed or 200 new rows, whatever its size (DEV-37712).
--
-- The list of what a caller may read comes from nodes_readable_idx alone (102-readable-once.sql), but
-- for the rows on a page written since the last vacuum: those it reads from the table, one by one. With
-- a server's own settings (20% of the table by default, 5% on a server tuned for it) a table of 40,000 rows
-- waits for about 2,000 changed or 3,000 new ones, and by then most pages are such pages: 21,600 pages
-- read a list on average over four hours of an import, and 5,100 with these settings.
--
-- Nothing is set where all four values are there already: a later run takes no lock on nodes from here.
-- The first one takes SHARE UPDATE EXCLUSIVE, which no read and no write waits for.
--
-- It stays before 30-access.sql, and so before every grant and revoke on nodes (the first is the revoke
-- that 47-worker-policies.sql builds in its loop over the tables). A grant or a revoke changes the row
-- of nodes in pg_class, and a vacuum writes that row when it ends: it waits for
-- this transaction then, with its lock on nodes held. Asked for after the grants, the lock below waits
-- for that vacuum: a deadlock, and the deploy starts its files over. Asked for here, it only waits for a
-- vacuum that runs, and the next one waits for the deploy (db/test/nodes-vacuum.test.ts). nodes itself is
-- there: the Drizzle migrations make it, and all of them run before the first file of this folder.
--
-- To undo it, delete this file and run once, by hand:
--   alter table nodes reset (autovacuum_vacuum_threshold, autovacuum_vacuum_scale_factor,
--     autovacuum_vacuum_insert_threshold, autovacuum_vacuum_insert_scale_factor);
-- The file alone taken away leaves the values, and with the file still there the next deploy that
-- changed a file of this folder sets them again.
do $$
begin
  if not exists (
    select 1 from pg_class c
     where c.oid = 'public.nodes'::regclass
       and c.reloptions @> array[
         'autovacuum_vacuum_threshold=100', 'autovacuum_vacuum_scale_factor=0',
         'autovacuum_vacuum_insert_threshold=200', 'autovacuum_vacuum_insert_scale_factor=0']
  ) then
    alter table public.nodes set (
      autovacuum_vacuum_threshold = 100, autovacuum_vacuum_scale_factor = 0,
      autovacuum_vacuum_insert_threshold = 200, autovacuum_vacuum_insert_scale_factor = 0);
  end if;
end $$;
