ALTER TABLE "dream_runs" ADD COLUMN "merge_sweep" text;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD CONSTRAINT "dream_runs_merge_sweep_check" CHECK ("merge_sweep" in ('running', 'done'));