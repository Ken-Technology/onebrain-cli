ALTER TABLE "dream_runs" ADD COLUMN "links_after_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD COLUMN "links_after_id" uuid;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD COLUMN "contradictions_after_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD COLUMN "contradictions_after_id" uuid;