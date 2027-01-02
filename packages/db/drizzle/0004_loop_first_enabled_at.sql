ALTER TABLE "loop_settings" ADD COLUMN "first_enabled_at" timestamp with time zone;--> statement-breakpoint
-- A workspace switched on before this column existed: its first switch-on is not known, and enabled_at is the earliest one kept.
UPDATE "loop_settings" SET "first_enabled_at" = "enabled_at" WHERE "first_enabled_at" IS NULL AND "enabled_at" IS NOT NULL;
