ALTER TABLE "agent_addresses" ADD COLUMN "hears" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_addresses" ADD COLUMN "hears_for" uuid;