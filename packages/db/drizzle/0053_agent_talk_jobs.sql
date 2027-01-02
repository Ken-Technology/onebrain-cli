CREATE TABLE "agent_talk_jobs" (
	"talk_id" uuid NOT NULL,
	"job_id" uuid,
	"workspace_id" uuid NOT NULL,
	"person_id" uuid,
	"shelf" text NOT NULL,
	"needs_person_id" uuid,
	"last_at" timestamp with time zone NOT NULL,
	"shut" boolean NOT NULL,
	"access_checked_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"seen_own" boolean DEFAULT true NOT NULL,
	"seen_keys" uuid[],
	"seen_state" text DEFAULT 'open' NOT NULL,
	"seen_state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_shelf" text NOT NULL,
	CONSTRAINT "agent_talk_jobs_once" UNIQUE NULLS NOT DISTINCT("talk_id","job_id","person_id"),
	CONSTRAINT "agent_talk_jobs_shelf_check" CHECK ("shelf" in ('waiting', 'between', 'inside')),
	CONSTRAINT "agent_talk_jobs_seen_state_check" CHECK ("seen_state" in ('open', 'needs', 'waiting', 'settled')),
	CONSTRAINT "agent_talk_jobs_seen_shelf_check" CHECK ("seen_shelf" in ('waiting', 'between', 'inside'))
);
--> statement-breakpoint
DROP INDEX "agent_talks_in_idx";--> statement-breakpoint
DROP INDEX "agent_jobs_open_idx";--> statement-breakpoint
DROP INDEX "agent_talks_list_idx";--> statement-breakpoint
DROP INDEX "agent_talks_waiting_idx";--> statement-breakpoint
ALTER TABLE "agent_talk_jobs" ADD CONSTRAINT "agent_talk_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_talk_jobs" ADD CONSTRAINT "agent_talk_jobs_talk_fk" FOREIGN KEY ("workspace_id","talk_id") REFERENCES "public"."agent_talks"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_job_idx" ON "agent_talk_jobs" USING btree ("workspace_id","job_id","last_at" DESC NULLS FIRST,"talk_id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_person_idx" ON "agent_talk_jobs" USING btree ("workspace_id","person_id","shelf","last_at" DESC NULLS FIRST,"talk_id" DESC NULLS FIRST,"seen_at","access_checked_at","shut","needs_person_id","job_id");--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_behind_idx" ON "agent_talk_jobs" USING btree ("workspace_id","person_id","seen_shelf","seen_at" DESC NULLS FIRST,"talk_id" DESC NULLS FIRST,"last_at","access_checked_at","shut","needs_person_id","seen_state") WHERE "seen_at" < "last_at";--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_shut_idx" ON "agent_talk_jobs" USING btree ("workspace_id","person_id","shelf","last_at" DESC NULLS FIRST,"talk_id" DESC NULLS FIRST,"seen_at") WHERE "shut";--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_needs_idx" ON "agent_talk_jobs" USING btree ("workspace_id","job_id","needs_person_id","last_at" DESC NULLS FIRST,"talk_id" DESC NULLS FIRST,"shut","person_id") WHERE "needs_person_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_open_idx" ON "agent_talk_jobs" USING btree ("workspace_id") WHERE not "seen_own";--> statement-breakpoint
CREATE INDEX "agent_talk_jobs_keys_idx" ON "agent_talk_jobs" USING btree ("workspace_id","person_id","seen_at" DESC NULLS FIRST,"seen_shelf") WHERE "seen_keys" is not null;--> statement-breakpoint
CREATE INDEX "agent_jobs_open_idx" ON "agent_jobs" USING btree ("workspace_id","open_last_note_at" DESC NULLS FIRST,"id" DESC NULLS FIRST,"access_checked_at") WHERE "open_notes" > 0;--> statement-breakpoint
CREATE INDEX "agent_talks_list_idx" ON "agent_talks" USING btree ("workspace_id","audience_id","crosses","last_at" DESC NULLS FIRST,"id" DESC NULLS FIRST,"access_checked_at");--> statement-breakpoint
CREATE INDEX "agent_talks_waiting_idx" ON "agent_talks" USING btree ("workspace_id","audience_id","last_at" DESC NULLS FIRST,"id" DESC NULLS FIRST,"access_checked_at") WHERE "state" = 'waiting';