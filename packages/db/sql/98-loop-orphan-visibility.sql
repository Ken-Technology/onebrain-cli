-- Task 40 (loop): a loop proposal that cites a memory that no longer exists shows to nobody.
-- Safe to run again.
--
-- Deleting a source deletes the memories learned only from it (delete_source,
-- 83-loop-orphans.sql). From that commit on, a proposal drafted from one of them must be as gone
-- to every caller as a missing one: 404 on read, accept and dismiss, absent from lists and counts.
-- The loop erases its stored text a little later (packages/domain/src/loop/tick/orphans.ts).
--
-- What was already so, and stays as it is:
--   - 82's policy hides an unshared loop proposal from a caller who cannot open one of its cited
--     memories, and nobody opens a memory that is not there. Every status, a private proposal
--     (private_to) included.
--   - restricted_evidence (77-settle-improvement.sql) counts a cited memory that no longer exists
--     as restricted, so an accept that loaded the proposal a moment before the delete committed
--     answers 409 and writes nothing, and the tick supersedes what it finds.
-- The one gap was a proposal its owner shared (shared_by set): 82 shows it to every reader of the
-- file without looking at its memories, because they are private to the one who shared it and no
-- reviewer could ever open them. A subquery in a policy runs with the caller's rights, so "is the
-- memory still there" needs a definer function for that one case.

-- Whether a citations array names a memory the current workspace no longer holds. Says nothing
-- about who may read one that is there. A ref that is not an id is skipped (cited_memory_ids).
create or replace function cites_missing_memory(p_citations jsonb) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from unnest(cited_memory_ids(p_citations)) as c(id)
     where not exists (select 1 from memories m
                        where m.workspace_id = app_workspace_id() and m.id = c.id))
$$;

revoke execute on function cites_missing_memory(jsonb) from public;
-- The API role: the policy below calls it for the loop's shared proposals.
grant execute on function cites_missing_memory(jsonb) to onebrain_app;

-- Replaces the improvements_app policy of 82-evidence-visibility.sql, which runs before this file
-- (migrate.ts runs every file in name order, in one transaction): 82's rule word for word, with
-- its offset 0 fence, plus the middle branch of the case. The write half is 78's. A later file
-- that replaces this policy carries all of it.
select onebrain_deploy.policy('improvements', 'improvements_app', $ddl$
create policy improvements_app on improvements for all to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and node_id in (select unnest((select readable_node_ids())))
         and (private_to is null or private_to = (select app_acts_as()))
         and case
               -- In order, cheapest first: only the loop's own rows pay for a look at memories.
               when proposed_by is distinct from (select loop_agent_id()) then true
               -- Shared by its owner: every reader of the file, while every cited memory exists.
               when shared_by is not null then not cites_missing_memory(citations)
               else not exists (
                 select 1
                   from jsonb_array_elements(case when jsonb_typeof(citations) = 'array'
                                                  then citations else '[]'::jsonb end) as c
                  where c ->> 'kind' = 'memory'
                    and not exists (
                      -- The case keeps the cast behind the pattern test, whatever order the
                      -- planner picks. A ref that is not an id finds nothing. offset 0 keeps
                      -- this one probe of memories (workspace_id, id) per citation: without it
                      -- the planner may make it an anti join that reads every memory the caller
                      -- can see once per proposal (2.5 s for 200 proposals and 20,000 memories).
                      select 1 from memories m
                       where m.workspace_id = (select app_workspace_id())
                         and m.id = case
                                      when c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                        then (c ->> 'ref')::uuid
                                    end
                      offset 0))
             end)
  with check (workspace_id = (select app_workspace_id())
              and can_write(node_id)
              and (private_to is null or private_to = (select app_acts_as())))
$ddl$);
