CREATE TABLE "dream_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"folder_node_id" uuid,
	"owner_principal_id" uuid,
	"state" text DEFAULT 'queued' NOT NULL,
	"memories_before" integer,
	"memories_after" integer,
	"merged" integer DEFAULT 0 NOT NULL,
	"linked" integer DEFAULT 0 NOT NULL,
	"archived" integer DEFAULT 0 NOT NULL,
	"rewritten" integer DEFAULT 0 NOT NULL,
	"settled" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "dream_runs_place_check" CHECK (("folder_node_id" is null) <> ("owner_principal_id" is null)),
	CONSTRAINT "dream_runs_state_check" CHECK ("state" in ('queued', 'running', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "erasures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"term_kind" text NOT NULL,
	"term_enc" "bytea",
	"state" text DEFAULT 'queued' NOT NULL,
	"counts" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "erasures_term_kind_check" CHECK ("term_kind" in ('email', 'name')),
	CONSTRAINT "erasures_state_check" CHECK ("state" in ('queued', 'running', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "item_usage" (
	"workspace_id" uuid NOT NULL,
	"item_kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"shown" integer DEFAULT 0 NOT NULL,
	"reads" integer DEFAULT 0 NOT NULL,
	"cited" integer DEFAULT 0 NOT NULL,
	"acted_ok" integer DEFAULT 0 NOT NULL,
	"acted_failed" integer DEFAULT 0 NOT NULL,
	"useful" integer DEFAULT 0 NOT NULL,
	"wrong" integer DEFAULT 0 NOT NULL,
	"not_relevant" integer DEFAULT 0 NOT NULL,
	"principals" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"reach" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_usage_pk" PRIMARY KEY("workspace_id","item_kind","item_id"),
	CONSTRAINT "item_usage_item_kind_check" CHECK ("item_kind" in ('memory', 'file', 'skill'))
);
--> statement-breakpoint
CREATE TABLE "memory_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"other_id" uuid NOT NULL,
	"type" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_links_unique" UNIQUE("memory_id","other_id","type"),
	CONSTRAINT "memory_links_order_check" CHECK ("memory_id" < "other_id"),
	CONSTRAINT "memory_links_type_check" CHECK ("type" in ('duplicate', 'contradicts'))
);
--> statement-breakpoint
CREATE TABLE "quality_daily" (
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"folder_node_id" uuid,
	"writer_kind" text,
	"source_kind" text,
	"numerator" integer NOT NULL,
	"denominator" integer NOT NULL,
	CONSTRAINT "quality_daily_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","day","metric","folder_node_id","writer_kind","source_kind"),
	CONSTRAINT "quality_daily_metric_check" CHECK ("metric" in ('hit', 'used_after_recall', 'correction', 'stale_use', 'revert', 'accuracy', 'junk')),
	CONSTRAINT "quality_daily_writer_kind_check" CHECK ("writer_kind" in ('user', 'agent', 'loop'))
);
--> statement-breakpoint
CREATE TABLE "quality_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"item_kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"folder_node_id" uuid,
	"label" text NOT NULL,
	"writer_kind" text NOT NULL,
	"source_kind" text,
	"endpoint" text NOT NULL,
	"sampled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quality_samples_unique" UNIQUE("workspace_id","item_kind","item_id"),
	CONSTRAINT "quality_samples_item_kind_check" CHECK ("item_kind" in ('memory', 'improvement')),
	CONSTRAINT "quality_samples_label_check" CHECK ("label" in ('right', 'wrong', 'duplicate', 'stale', 'sensitive')),
	CONSTRAINT "quality_samples_writer_kind_check" CHECK ("writer_kind" in ('user', 'agent', 'loop'))
);
--> statement-breakpoint
CREATE TABLE "usage_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"item_kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"principal_id" uuid NOT NULL,
	"event" text NOT NULL,
	"request_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"rolled_at" timestamp with time zone,
	CONSTRAINT "usage_events_item_kind_check" CHECK ("item_kind" in ('memory', 'file', 'skill')),
	CONSTRAINT "usage_events_event_check" CHECK ("event" in ('shown', 'read', 'cited', 'acted_ok', 'acted_failed', 'feedback_useful', 'feedback_wrong', 'feedback_not_relevant'))
);
--> statement-breakpoint
ALTER TABLE "improvements" DROP CONSTRAINT "improvements_status_check";--> statement-breakpoint
ALTER TABLE "memories" DROP CONSTRAINT "memories_status_check";--> statement-breakpoint
ALTER TABLE "memories" DROP CONSTRAINT "memories_kind_check";--> statement-breakpoint
ALTER TABLE "model_usage" DROP CONSTRAINT "model_usage_job_kind_check";--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "context_version" integer;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "drop_reason" text;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "deferred_reason" text;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "gate_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "gated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "verifier_confidence" real;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "applied_version" integer;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "reverted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "revert_reason" text;--> statement-breakpoint
ALTER TABLE "improvements" ADD COLUMN "reverted_by" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "source_tier" integer;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "verify_state" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "verifier_confidence" real;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "prior_status" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "time_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_targets" ADD COLUMN "fixed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "batch_id" uuid;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "global_paths" text[];--> statement-breakpoint
ALTER TABLE "dream_runs" ADD CONSTRAINT "dream_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dream_runs" ADD CONSTRAINT "dream_runs_folder_fk" FOREIGN KEY ("workspace_id","folder_node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasures" ADD CONSTRAINT "erasures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_usage" ADD CONSTRAINT "item_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_links" ADD CONSTRAINT "memory_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_links" ADD CONSTRAINT "memory_links_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_links" ADD CONSTRAINT "memory_links_other_fk" FOREIGN KEY ("workspace_id","other_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_daily" ADD CONSTRAINT "quality_daily_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_samples" ADD CONSTRAINT "quality_samples_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dream_runs_folder_idx" ON "dream_runs" USING btree ("workspace_id","folder_node_id","created_at");--> statement-breakpoint
CREATE INDEX "erasures_workspace_idx" ON "erasures" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "memory_links_other_idx" ON "memory_links" USING btree ("workspace_id","other_id");--> statement-breakpoint
CREATE INDEX "usage_events_item_idx" ON "usage_events" USING btree ("workspace_id","item_kind","item_id","at");--> statement-breakpoint
CREATE INDEX "usage_events_unrolled_idx" ON "usage_events" USING btree ("workspace_id","at") WHERE "rolled_at" is null;--> statement-breakpoint
CREATE INDEX "usage_events_request_idx" ON "usage_events" USING btree ("workspace_id","request_id") WHERE "request_id" is not null;--> statement-breakpoint
CREATE INDEX "improvements_reverted_by_idx" ON "improvements" USING btree ("workspace_id","reverted_by") WHERE "reverted_by" is not null;--> statement-breakpoint
CREATE INDEX "source_items_batch_idx" ON "source_items" USING btree ("workspace_id","batch_id") WHERE "batch_id" is not null;--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_origin_check" CHECK ("origin" in ('draft', 'new_file', 'new_skill', 'fix', 'reverify', 'revert'));--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_drop_reason_check" CHECK ("drop_reason" in ('unsupported', 'low_confidence', 'verifier_error', 'writers', 'link', 'large_deletion', 'evidence', 'moved', 'quarantine', 'script', 'skill_check'));--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_deferred_reason_check" CHECK ("deferred_reason" in ('gate', 'uncalibrated', 'cap', 'endpoint'));--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_revert_reason_check" CHECK ("revert_reason" in ('feedback', 'outcome', 'superseded'));--> statement-breakpoint
ALTER TABLE "improvements" ADD CONSTRAINT "improvements_status_check" CHECK ("status" in ('pending', 'accepted', 'dismissed', 'superseded', 'deferred', 'dropped'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_source_tier_check" CHECK ("source_tier" between 1 and 6);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_verify_state_check" CHECK ("verify_state" in ('waiting', 'capped', 'supported', 'unsupported', 'no_evidence'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_prior_status_check" CHECK ("prior_status" in ('unreviewed', 'accepted', 'rejected', 'retired', 'archived'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_status_check" CHECK ("status" in ('unreviewed', 'accepted', 'rejected', 'retired', 'archived'));--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_check" CHECK ("kind" in ('fact', 'decision', 'preference', 'procedure', 'correction', 'event', 'opinion'));--> statement-breakpoint
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_job_kind_check" CHECK ("job_kind" in ('extract', 'merge', 'draft', 'verify', 'judge', 'dream', 'fix', 'reverify'));--> statement-breakpoint
DROP INDEX "memories_dedupe_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "memories_dedupe_idx" ON "memories" USING btree ("workspace_id","dedupe_key") WHERE "valid_to" is null and "status" <> 'archived';