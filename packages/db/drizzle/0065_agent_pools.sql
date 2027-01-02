CREATE TABLE "agent_pool_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pool_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" uuid,
	"busy_until" timestamp with time zone,
	"fails" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"added_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_pool_members_unique" UNIQUE("pool_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "agent_pool_tasks" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pool_id" uuid NOT NULL,
	"member_id" uuid,
	"state" text DEFAULT 'at' NOT NULL,
	"why" text,
	"moved_to" uuid,
	"told_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_pool_tasks_state_check" CHECK ("state" in ('at', 'move', 'moved', 'done')),
	CONSTRAINT "agent_pool_tasks_why_check" CHECK ("why" in ('no_webhook', 'webhook_off', 'failing', 'busy', 'paused', 'key_paused', 'gone', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "agent_pool_use" (
	"member_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"workspace_id" uuid NOT NULL,
	"tasks" integer DEFAULT 0 NOT NULL,
	"seconds" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agent_pool_use_member_id_hour_pk" PRIMARY KEY("member_id","hour")
);
--> statement-breakpoint
CREATE TABLE "agent_pools" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_pool_members" ADD CONSTRAINT "agent_pool_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_members" ADD CONSTRAINT "agent_pool_members_pool_id_agent_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."agent_pools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_members" ADD CONSTRAINT "agent_pool_members_member_id_agent_addresses_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."agent_addresses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_tasks" ADD CONSTRAINT "agent_pool_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_tasks" ADD CONSTRAINT "agent_pool_tasks_pool_id_agent_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."agent_pools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_tasks" ADD CONSTRAINT "agent_pool_tasks_member_id_agent_addresses_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."agent_addresses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_use" ADD CONSTRAINT "agent_pool_use_member_id_agent_addresses_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."agent_addresses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pool_use" ADD CONSTRAINT "agent_pool_use_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pools" ADD CONSTRAINT "agent_pools_id_agent_addresses_id_fk" FOREIGN KEY ("id") REFERENCES "public"."agent_addresses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_pools" ADD CONSTRAINT "agent_pools_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_pool_members_member_idx" ON "agent_pool_members" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "agent_pool_members_workspace_idx" ON "agent_pool_members" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_pool_tasks_member_idx" ON "agent_pool_tasks" USING btree ("member_id") WHERE "state" = 'at';--> statement-breakpoint
CREATE INDEX "agent_pool_tasks_live_idx" ON "agent_pool_tasks" USING btree ("workspace_id") WHERE "state" in ('at', 'move');--> statement-breakpoint
CREATE INDEX "agent_pool_tasks_pool_idx" ON "agent_pool_tasks" USING btree ("pool_id");--> statement-breakpoint
CREATE INDEX "agent_pool_tasks_created_idx" ON "agent_pool_tasks" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "agent_pool_use_hour_idx" ON "agent_pool_use" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "agent_pool_use_workspace_idx" ON "agent_pool_use" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_pools_workspace_idx" ON "agent_pools" USING btree ("workspace_id");