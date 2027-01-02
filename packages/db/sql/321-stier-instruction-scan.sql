-- S-tier task 202 (DEV-17392): the one-time instruction scan of a workspace's memories
-- (packages/domain/src/loop/tick/scan-instructions.ts). The memories saved before the instruction
-- detector were tiered by kind only (223-stier-trust-tiers.sql), so the loop reads each live memory
-- once with the detector, in id order, and keeps its place in loop_settings: the id of the last
-- memory it read and when it finished. The row policy loop_settings_loop (70-loop-tables.sql)
-- already admits an update inside the workspace; these are the columns it needs. 71-loop-role.sql
-- revokes everything from the loop first, column grants included, and this file sorts after it, so
-- the grant is given again on every run. Safe to run again.
grant update (instruction_scan_after, instruction_scan_done_at) on loop_settings to onebrain_loop;
