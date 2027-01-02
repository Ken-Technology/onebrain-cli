ALTER TABLE "agent_messages" ADD COLUMN "answers" uuid[];--> statement-breakpoint
ALTER TABLE "agent_talks" ADD COLUMN "decided_at" timestamp with time zone;