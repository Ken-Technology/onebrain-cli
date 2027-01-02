ALTER TABLE "dream_runs" ADD COLUMN "merge_after_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD COLUMN "merge_after_id" uuid;