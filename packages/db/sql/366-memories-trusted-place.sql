-- A place's live memories of tier 1 to 3 (DEV-32897). The verifier compares a memory with the nearest
-- of them (packages/domain/src/verify/memory.ts, nearest): it counts them, and reads them all while a
-- place has at most 5,000. Before, a check in a large place walked 20,000 vectors of the workspace,
-- about 196,000 buffers, and mostly met a handful of the folder's own; in a small place it
-- read every memory of the place. A place is a folder, or a person's memories with no folder, hence
-- the owner.
--
-- The predicate says the tiers as coalesce(source_tier, 4) <= 3: the same rows as source_tier between
-- 1 and 3, since a tier is null or 1 to 6 and null reads as 4. The planner uses the index for any
-- statement whose filter implies the predicate, and it cannot tell that "between 1 and 3" does. So the
-- index serves the count and the exact read, which say it in these words, and leaves the plan of
-- every other statement as it was, the verifier's own for a place with more than 5,000 included.
--
-- This folder runs inside one transaction on every migrate, so the index cannot be built
-- concurrently here, and "if not exists" makes every later run a no-op. onebrain_deploy.index refuses
-- to build it on a table of over 100,000 rows, and the deploy stops. On such a table, run this first
-- with the admin connection, then migrate:
--   create index concurrently if not exists memories_trusted_place_idx on memories
--     (workspace_id, folder_node_id, owner_principal_id)
--     where coalesce(source_tier, 4) <= 3 and status in ('unreviewed', 'accepted') and valid_to is null;
-- Then check that this answers true:
--   select indisvalid from pg_index where indexrelid = 'memories_trusted_place_idx'::regclass;
-- A concurrent build that fails leaves an invalid index, which the planner ignores and
-- onebrain_deploy.index refuses, and running the statement again only skips it with a notice: drop it
-- and build again.
select onebrain_deploy.index($ddl$
create index if not exists memories_trusted_place_idx on memories
  (workspace_id, folder_node_id, owner_principal_id)
  where coalesce(source_tier, 4) <= 3 and status in ('unreviewed', 'accepted') and valid_to is null
$ddl$);
