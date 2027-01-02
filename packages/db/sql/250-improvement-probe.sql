-- DEV-15109: the improvements policy finds each memory a loop proposal cites by its id, through the
-- index. Safe to run again.
--
-- 82's rule (98 carries it) checks every memory an unshared loop proposal cites with one probe of
-- memories per citation. The probe compared m.id with the citation's ref cast to a uuid, written
-- inside the probe. memories has row-level security, and Postgres uses a condition the policy did
-- not write for an index only when it is leakproof: the text-to-uuid cast is not (17.11 still took
-- it; 17.12, which the images hold, does not). So each probe read every memory of the workspace
-- and kept the one it wanted: 2 seconds a probe at 500,000 memories. With many loop proposals
-- that each cite a few memories, a list or count of improvements then takes minutes, and a few
-- of them can hold every connection of the API's pool.
--
-- Here a lateral subquery makes the id from the ref, and its offset 0 keeps the planner from
-- folding the cast back into the probe: the probe compares m.id with a plain uuid, which the index
-- on memories (workspace_id, id) takes. Nothing else changes: who sees what is 98's rule word for
-- word, its offset 0 fence on the probe included. The write half is 78's. A later file that
-- replaces this policy carries all of it, and keeps the cast out of the probe
-- (packages/domain/test/loop/evidence-visibility.test.ts, "the cost", checks the plan).
select onebrain_deploy.policy('improvements', 'improvements_app', $ddl$
create policy improvements_app on improvements for all to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and case when (select readable_node_ids())[width_bucket(node_id, (select readable_node_ids()))] = node_id
                  then true else false end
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
                  cross join lateral (
                    -- The case keeps the cast behind the pattern test, whatever order the
                    -- planner picks: a ref that is not an id is null here and finds nothing.
                    -- offset 0 keeps the cast in this subquery, out of the probe below.
                    select case
                             when c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                               then (c ->> 'ref')::uuid
                           end as id
                    offset 0) as cited
                  where c ->> 'kind' = 'memory'
                    and not exists (
                      -- offset 0 keeps this one probe of memories (workspace_id, id) per
                      -- citation: without it the planner may make it an anti join that reads
                      -- every memory the caller can see once per proposal.
                      select 1 from memories m
                       where m.workspace_id = (select app_workspace_id())
                         and m.id = cited.id
                      offset 0))
             end)
  with check (workspace_id = (select app_workspace_id())
              and can_write(node_id)
              and (private_to is null or private_to = (select app_acts_as())))
$ddl$);
