ALTER TABLE "model_usage" DROP CONSTRAINT "model_usage_job_kind_check";--> statement-breakpoint
-- NOT VALID, as 0031 added it: the new list holds the old one, so every row there passes it, and a check of the whole table (over a million rows on a large one) would hold its lock for nothing (migrate-guard.test.ts). New rows are checked from now on.
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_job_kind_check" CHECK ("job_kind" in ('extract', 'merge', 'draft', 'verify', 'judge', 'dream', 'fix', 'reverify', 'summarize', 'access')) NOT VALID;
