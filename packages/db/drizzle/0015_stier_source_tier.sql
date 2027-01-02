ALTER TABLE "source_items" ADD COLUMN "source_tier" integer;--> statement-breakpoint
ALTER TABLE "source_items" ADD CONSTRAINT "source_items_source_tier_check" CHECK ("source_tier" between 1 and 6);