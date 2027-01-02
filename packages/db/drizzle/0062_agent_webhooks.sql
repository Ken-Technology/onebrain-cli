CREATE TABLE "agent_wakes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"address_id" uuid NOT NULL,
	"message_id" uuid,
	"task" boolean NOT NULL,
	"state" text DEFAULT 'new' NOT NULL,
	"place" integer,
	"tell" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_at" timestamp with time zone,
	"called_at" timestamp with time zone,
	"status" integer,
	"fault" text,
	"opened_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"closed_why" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_wakes_state_check" CHECK ("state" in ('new', 'waiting', 'due', 'called', 'failed', 'dropped')),
	CONSTRAINT "agent_wakes_tell_check" CHECK ("tell" in ('place', 'failed')),
	CONSTRAINT "agent_wakes_fault_check" CHECK ("fault" in ('address', 'connect', 'timeout', 'redirect', 'status', 'gone')),
	CONSTRAINT "agent_wakes_closed_why_check" CHECK ("closed_why" in ('answered', 'time', 'failed', 'off'))
);
--> statement-breakpoint
CREATE TABLE "agent_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"address_id" uuid NOT NULL,
	"url_enc" "bytea" NOT NULL,
	"key_enc" "bytea" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"one_at_a_time" boolean DEFAULT true NOT NULL,
	"task_minutes" integer DEFAULT 120 NOT NULL,
	"send_text" boolean DEFAULT false NOT NULL,
	"failing_since" timestamp with time zone,
	"off_why" text,
	"off_at" timestamp with time zone,
	"owner_told_at" timestamp with time zone,
	"set_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_webhooks_address_unique" UNIQUE("address_id"),
	CONSTRAINT "agent_webhooks_off_why_check" CHECK ("off_why" in ('failed')),
	CONSTRAINT "agent_webhooks_task_minutes_check" CHECK ("task_minutes" > 0)
);
--> statement-breakpoint
ALTER TABLE "agent_wakes" ADD CONSTRAINT "agent_wakes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_wakes" ADD CONSTRAINT "agent_wakes_address_id_agent_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "public"."agent_addresses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_webhooks" ADD CONSTRAINT "agent_webhooks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_webhooks" ADD CONSTRAINT "agent_webhooks_address_id_agent_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "public"."agent_addresses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_wakes_address_idx" ON "agent_wakes" USING btree ("address_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "agent_wakes_message_idx" ON "agent_wakes" USING btree ("message_id") WHERE "message_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_wakes_todo_idx" ON "agent_wakes" USING btree ("workspace_id","next_at") WHERE "state" in ('new', 'waiting', 'due') or "tell" is not null;--> statement-breakpoint
CREATE INDEX "agent_wakes_over_idx" ON "agent_wakes" USING btree ("created_at") WHERE "state" in ('called', 'failed', 'dropped');--> statement-breakpoint
CREATE INDEX "agent_wakes_open_idx" ON "agent_wakes" USING btree ("address_id") WHERE "task" and "closed_at" is null;--> statement-breakpoint
CREATE INDEX "agent_webhooks_workspace_idx" ON "agent_webhooks" USING btree ("workspace_id");