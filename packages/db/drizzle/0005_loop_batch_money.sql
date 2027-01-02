ALTER TABLE "loop_batches" ADD COLUMN "estimate_microusd" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "loop_batches" ADD COLUMN "cleanup" jsonb;