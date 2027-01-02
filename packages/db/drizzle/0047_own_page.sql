ALTER TABLE "invites" DROP CONSTRAINT "invites_kind_check";--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "agent_key" uuid;--> statement-breakpoint
ALTER TABLE "web_sessions" ADD COLUMN "agent_key" uuid;--> statement-breakpoint
-- NOT VALID, as 0041: the new list holds the old one, so every row there passes it.
ALTER TABLE "invites" ADD CONSTRAINT "invites_kind_check" CHECK ("kind" in ('connect', 'page', 'decide')) NOT VALID;