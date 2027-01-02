ALTER TABLE "activity_daily" DROP CONSTRAINT "activity_daily_via_check";--> statement-breakpoint
-- NOT VALID: the new list holds the old one, so every row there passes it, and a check of the whole table would hold its lock for nothing (migrate-guard.test.ts). New rows are checked from now on.
ALTER TABLE "activity_daily" ADD CONSTRAINT "activity_daily_via_check" CHECK ("via" in ('rest', 'mcp', 'cli', 'desktop', 'worker', 'unknown')) NOT VALID;
