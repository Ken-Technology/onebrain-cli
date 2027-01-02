ALTER TABLE "model_usage" DROP CONSTRAINT "model_usage_job_kind_check";--> statement-breakpoint
ALTER TABLE "source_items" ALTER COLUMN "content_enc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "content_blob" uuid;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "content_bytes" integer;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "summary_enc" "bytea";--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "summary_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "content_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_keys" ADD COLUMN "recovery_wrapped_key" "bytea";--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "transcript_retention_days" integer DEFAULT 180;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "transcript_retention_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "transcript_expire_started_at" timestamp with time zone;--> statement-breakpoint
-- NOT VALID: the new list holds the old one, so every row there passes it, and a check of the whole table would hold its lock for nothing (migrate-guard.test.ts). New rows are checked from now on. Validate it by hand on a large database when it is quiet.
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_job_kind_check" CHECK ("job_kind" in ('extract', 'merge', 'draft', 'verify', 'judge', 'dream', 'fix', 'reverify', 'summarize')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_transcript_retention_days_check" CHECK ("transcript_retention_days" between 30 and 3650);