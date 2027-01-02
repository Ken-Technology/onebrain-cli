-- S-tier task 198 (DEV-17381): remember's quote keeps the stronger tier too, as the loop's does
-- (315-stier-evidence-stronger-tier.sql). A reworded save in the same place reuses the source row of
-- the same words saved there before (insertSource, packages/domain/src/memories/store.ts), so a
-- person's repeat of an agent's merged rewording finds that quote (memory_evidence_memory_source_idx)
-- already there at the agent's tier 4. mergeDuplicate (packages/domain/src/memories/dedupe.ts) then
-- sets that row's source_tier to the save's when it is stronger, so delete_source
-- (236-stier-source-delete.sql) reads the person's 1 and never drops the memory to 4 once another
-- source goes. The quote, memory and source stay as they were.
--
-- The API role may update a quote on the rows its insert policy admits (memory_evidence_app_insert,
-- 110-stier-tables.sql): a memory the caller may write, with a source the caller reads. Only the
-- source_tier column: 70-loop-tables.sql revokes everything on memory_evidence from onebrain_app
-- first, column grants included, and this file sorts after it and after 110's insert grant, so the
-- grant is given again on every run. Safe to run again.
select onebrain_deploy.policy('memory_evidence', 'memory_evidence_app_update', $ddl$
create policy memory_evidence_app_update on memory_evidence for update to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m
                      where m.id = memory_evidence.memory_id
                        and ((m.folder_node_id is not null and can_write(m.folder_node_id))
                             or (m.folder_node_id is null
                                 and m.owner_principal_id = (select app_acts_as()))))
         and exists (select 1 from source_items s
                      where s.id = memory_evidence.source_item_id))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);

grant update (source_tier) on memory_evidence to onebrain_app;
