ALTER TABLE "file_versions" ADD COLUMN "size_bytes" integer;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "asked_by" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "decided_by" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "principals" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "principals" ADD COLUMN "timezone" text;--> statement-breakpoint
ALTER TABLE "principals" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "skill_versions" ADD COLUMN "author_principal_id" uuid;--> statement-breakpoint
ALTER TABLE "skill_versions" ADD COLUMN "via" text;