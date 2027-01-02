ALTER TABLE "agent_messages" ADD COLUMN "answer_id" uuid;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "agent_messages_at" timestamp with time zone;