-- Who may read a loop proposal. A proposal by the workspace's one-brain agent (loop_agent_id(),
-- 72-loop-agent.sql) was written from memories: its title, its why and its new body say what they
-- say. 78's policy shows an improvement to whoever can read its file, so a person given a grant on
-- the file alone could read a proposal drafted from a folder they may not read. From here a loop
-- proposal shows only to a caller who can read every memory it cites. Safe to run again.
--
-- "Can read" is the memories policy itself (memories_app, 32-access-fast.sql): a subquery in a
-- policy runs with the caller's rights, so the memories it finds are the ones the caller could
-- open with GET memories/{id}. A memory citation that finds nothing hides the proposal: a memory
-- the caller may not read, one that no longer exists, a ref that is not an id. Citations of kind
-- source or file are not read.
--
-- Every status. A pending, superseded or dismissed proposal never became the file's text, and an
-- accepted one keeps the model's draft in new_body_enc even when the reviewer edited it before
-- accepting (improvements/accept.ts writes the edit to the new version only); its title and why
-- were never the file's. Not covered: a proposal by a person or by any other agent, and one whose
-- owner shared it (shared_by, 78): accepting it was their consent to show the change to the
-- file's readers, and the memories it cites stay as private as they were.
--
-- Replaces the improvements_app policy of 78-private-improvements.sql, which runs before this
-- file (migrate.ts runs every file in name order, in one transaction): 78's rule word for word,
-- plus one clause in the read half. The write half is 78's. 78's trigger and functions, and the
-- worker's and the loop's policies, are not touched. No function is created and nothing granted:
-- onebrain_app may already execute every function named here. A later file that replaces this
-- policy carries both clauses.
select onebrain_deploy.policy('improvements', 'improvements_app', $ddl$
create policy improvements_app on improvements for all to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and node_id in (select unnest((select readable_node_ids())))
         and (private_to is null or private_to = (select app_acts_as()))
         and case
               -- In order, cheapest first: only the loop's own unshared rows pay for the subquery.
               when proposed_by is distinct from (select loop_agent_id()) or shared_by is not null
                 then true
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
