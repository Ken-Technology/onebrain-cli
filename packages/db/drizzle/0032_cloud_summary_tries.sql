ALTER TABLE "source_items" ADD COLUMN "summary_tried_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "summary_tries" smallint DEFAULT 0 NOT NULL;