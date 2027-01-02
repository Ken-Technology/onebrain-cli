CREATE TABLE "extractions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_item_id" uuid NOT NULL,
	"ordinal" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"batch_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"model" text,
	"error_kind" text,
	"candidates_enc" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "extractions_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "extractions_state_check" CHECK ("state" in ('queued', 'submitted', 'extracted', 'done', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "loop_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider_batch_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'submitted' NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"items" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loop_batches_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "loop_batches_kind_check" CHECK ("kind" in ('extract', 'draft')),
	CONSTRAINT "loop_batches_state_check" CHECK ("state" in ('submitted', 'finished', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "loop_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"mode" text DEFAULT 'batch' NOT NULL,
	"endpoint" text,
	"key_enc" "bytea",
	"monthly_cap_cents" integer,
	"paused_reason" text,
	"agent_id" uuid,
	"enabled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loop_settings_mode_check" CHECK ("mode" in ('batch', 'direct')),
	CONSTRAINT "loop_settings_paused_reason_check" CHECK ("paused_reason" in ('cap', 'endpoint')),
	CONSTRAINT "loop_settings_cap_check" CHECK ((not "enabled" or "monthly_cap_cents" is not null) and "monthly_cap_cents" >= 0),
	CONSTRAINT "loop_settings_key_check" CHECK ("key_enc" is null or "endpoint" is not null)
);
--> statement-breakpoint
CREATE TABLE "memory_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"source_item_id" uuid NOT NULL,
	"quote_enc" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_evidence_workspace_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "memory_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"improvement_id" uuid,
	"considered_version" integer,
	"score" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_targets_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "memory_targets_state_check" CHECK ("state" in ('waiting', 'considered', 'cited'))
);
--> statement-breakpoint
CREATE TABLE "model_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_kind" text NOT NULL,
	"endpoint" text NOT NULL,
	"model" text NOT NULL,
	"chars_read" integer NOT NULL,
	"input_tokens" integer NOT NULL,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_microusd" bigint NOT NULL,
	"batch" boolean DEFAULT false NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_usage_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "model_usage_job_kind_check" CHECK ("job_kind" in ('extract', 'merge', 'draft'))
);
--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "private_to" uuid;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "shared_by" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "targeted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_source_item_fk" FOREIGN KEY ("workspace_id","source_item_id") REFERENCES "public"."source_items"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loop_batches" ADD CONSTRAINT "loop_batches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loop_settings" ADD CONSTRAINT "loop_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_evidence" ADD CONSTRAINT "memory_evidence_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_evidence" ADD CONSTRAINT "memory_evidence_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_evidence" ADD CONSTRAINT "memory_evidence_source_item_fk" FOREIGN KEY ("workspace_id","source_item_id") REFERENCES "public"."source_items"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_targets" ADD CONSTRAINT "memory_targets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_targets" ADD CONSTRAINT "memory_targets_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_targets" ADD CONSTRAINT "memory_targets_node_fk" FOREIGN KEY ("workspace_id","node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "extractions_source_ordinal_idx" ON "extractions" USING btree ("source_item_id","ordinal");--> statement-breakpoint
CREATE INDEX "extractions_state_idx" ON "extractions" USING btree ("workspace_id","state");--> statement-breakpoint
CREATE INDEX "extractions_batch_idx" ON "extractions" USING btree ("workspace_id","batch_id") WHERE "batch_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "memory_evidence_memory_source_idx" ON "memory_evidence" USING btree ("memory_id","source_item_id");--> statement-breakpoint
CREATE INDEX "memory_evidence_source_item_idx" ON "memory_evidence" USING btree ("workspace_id","source_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_targets_memory_node_idx" ON "memory_targets" USING btree ("memory_id","node_id");--> statement-breakpoint
CREATE INDEX "memory_targets_node_state_idx" ON "memory_targets" USING btree ("workspace_id","node_id","state");--> statement-breakpoint
CREATE INDEX "memory_targets_improvement_idx" ON "memory_targets" USING btree ("workspace_id","improvement_id") WHERE "improvement_id" is not null;--> statement-breakpoint
CREATE INDEX "model_usage_at_idx" ON "model_usage" USING btree ("workspace_id","at");--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_private_to_principals_id_fk" FOREIGN KEY ("private_to") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "improvements_private_to_idx" ON "improvements" USING btree ("private_to") WHERE "private_to" is not null;--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_workspace_id_unique" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_check" CHECK ("kind" in ('fact', 'decision', 'preference', 'procedure', 'correction'));