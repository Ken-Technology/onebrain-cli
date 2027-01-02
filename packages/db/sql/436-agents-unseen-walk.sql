-- DEV-35560: agents_unseen() asks about one agent at a time, and is over at its first memory that
-- waits. Safe to run again.
--
-- 379-to-decide.sql's function, word for word, with two lines more at the end of its "exists": the
-- same rows, to the same callers. There it said that it stops at the first memory of each agent, and
-- Postgres ran it otherwise once the table's statistics were gathered: as one join over every memory
-- that waits in the workspace, whoever it waits for. With 52,500 waiting, 49,875 of them for a
-- person, it read 159,194 pages (201 ms) to name one agent, and 2,008,788 (2.3 s) with 500,000. Now
-- 3,134 pages (4.5 ms) for either, 3,000 of them the workspace's principals. GET status asks it for
-- an admin: the admin page's Status and `onebrain status`.
--
-- The two lines, and packages/domain/test/access-rules/unseen.test.ts fails without either:
-- - "offset 0": Postgres asks once for each agent nobody looks after, and no longer joins them to all
--   that waits.
-- - "order by", in the order of memory_access_person_idx: Postgres reads that index, which holds one
--   agent's rows together. Without it Postgres takes each agent to hold a good part of what waits, so
--   reads memory_access from its start, and for an agent with nothing waiting to its end (36,603
--   pages, 264 ms).
-- The order stays on the "exists" itself. On memory_access alone, in a subquery of its own, Postgres
-- plans that subquery to be read whole: with statistics from when the table was a hundredth of its
-- size it then, on some fills, read all of memory_access for each agent and sorted what it found
-- (34,503 pages, 293 ms).
--
-- What it reads still grows with two things:
-- - The agents nobody looks after: 2 to 4 pages of the index for each, whatever waits. 379's join paid
--   nothing for each, so it was the faster one where fewer memories wait in the workspace than it has
--   such agents: 6.6 ms against 10 ms with 500 waiting and 3,000 agents.
-- - The rows of one such agent that do not count any more (a person decided about them, or their
--   valid_to has passed), which it goes through until a memory of that agent waits. 379's read them too.
--
-- Same name, arguments, return type and grants: a release from before this file runs over the same
-- database and gets the same names.
create or replace function agents_unseen() returns setof text
  language sql stable security definer set search_path = public, pg_temp as $$
  select p.display_name from principals p
   where p.workspace_id = app_workspace_id() and p.kind = 'agent' and p.owner_kind = 'workspace'
     and p.person_principal_id is null and access_rules_admin()
     and exists (
       select 1 from memory_access a
        cross join lateral (
          select l.access_keys from memories l
           where l.id = a.memory_id and l.status in ('unreviewed', 'accepted')
             and (l.valid_to is null or l.valid_to > now())
          offset 0) m
        where a.workspace_id = p.workspace_id and a.person_id = p.id and a.state <> 'ruled'
          and p.id = any (m.access_keys)
        order by a.created_at, a.memory_id
       offset 0)
   order by p.display_name
$$;

revoke execute on function agents_unseen() from public;
grant execute on function agents_unseen() to onebrain_app;
