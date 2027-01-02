ALTER TABLE "workspaces" ADD COLUMN "delete_resends" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "delete_resent_at" timestamp with time zone;