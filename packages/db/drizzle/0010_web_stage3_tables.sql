CREATE TABLE "activity_cursor" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "activity_daily" (
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"via" text NOT NULL,
	"resource_id" uuid,
	"count" integer NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	CONSTRAINT "activity_daily_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","day","kind","actor_id","via","resource_id"),
	CONSTRAINT "activity_daily_kind_check" CHECK ("kind" in ('search', 'search_empty', 'file_read', 'skill_read', 'memory_saved', 'improvement_accepted', 'improvement_dismissed')),
	CONSTRAINT "activity_daily_via_check" CHECK ("via" in ('rest', 'mcp', 'cli', 'worker', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "file_blobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"media_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"bytes_hash" text NOT NULL,
	"store_key" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_blobs_unique" UNIQUE("node_id","version"),
	CONSTRAINT "file_blobs_media_type_check" CHECK ("media_type" in ('application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.onebrain.board+json'))
);
--> statement-breakpoint
CREATE TABLE "folder_reviewers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"principal_id" uuid,
	"group_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "folder_reviewers_principal_unique" UNIQUE("node_id","principal_id"),
	CONSTRAINT "folder_reviewers_group_unique" UNIQUE("node_id","group_id"),
	CONSTRAINT "folder_reviewers_one_check" CHECK (("principal_id" is null) <> ("group_id" is null))
);
--> statement-breakpoint
CREATE TABLE "node_meta" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"sensitivity" text,
	"review_by" date,
	"review_every_days" integer,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"description_enc" "bytea",
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_meta_sensitivity_check" CHECK ("sensitivity" in ('public', 'internal', 'confidential')),
	CONSTRAINT "node_meta_review_every_days_check" CHECK ("review_every_days" between 1 and 730)
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "activity_cursor" ADD CONSTRAINT "activity_cursor_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_daily" ADD CONSTRAINT "activity_daily_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_node_fk" FOREIGN KEY ("workspace_id","node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_reviewers" ADD CONSTRAINT "folder_reviewers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_reviewers" ADD CONSTRAINT "folder_reviewers_node_fk" FOREIGN KEY ("workspace_id","node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_meta" ADD CONSTRAINT "node_meta_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_meta" ADD CONSTRAINT "node_meta_node_fk" FOREIGN KEY ("workspace_id","node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_daily_resource_idx" ON "activity_daily" USING btree ("workspace_id","resource_id","day");--> statement-breakpoint
CREATE INDEX "file_blobs_store_key_idx" ON "file_blobs" USING btree ("store_key");--> statement-breakpoint
CREATE INDEX "file_blobs_workspace_idx" ON "file_blobs" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "file_blobs_created_by_idx" ON "file_blobs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "folder_reviewers_workspace_idx" ON "folder_reviewers" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "folder_reviewers_principal_idx" ON "folder_reviewers" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "folder_reviewers_group_idx" ON "folder_reviewers" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "folder_reviewers_created_by_idx" ON "folder_reviewers" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "node_meta_tags_idx" ON "node_meta" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "node_meta_review_by_idx" ON "node_meta" USING btree ("workspace_id","review_by");--> statement-breakpoint
CREATE INDEX "node_meta_reviewed_by_idx" ON "node_meta" USING btree ("reviewed_by");--> statement-breakpoint
CREATE INDEX "node_meta_updated_by_idx" ON "node_meta" USING btree ("updated_by");