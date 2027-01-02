ALTER TABLE "memory_targets" ADD COLUMN "bad_answers" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A row a fix held since task 217 shipped may be held for an answer it could not use, which then waited reverifyDays: it is tried again a day after its hold, as one unusable answer is now. One held as too long for one job that day is held again at once (no model call).
UPDATE "memory_targets" SET "bad_answers" = 1 WHERE "state" = 'cited' AND "fixed_at" IS NULL AND "considered_version" IS NOT NULL AND "updated_at" >= '2026-11-27T00:00:00Z';--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "captured_by" uuid;
