ALTER TABLE "agent_keys" ADD COLUMN "last_captured_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "loop_settings" ADD COLUMN "endpoint_failed_at" timestamp with time zone;