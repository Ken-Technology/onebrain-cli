CREATE TABLE "memory_count_fills" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"cursor_id" uuid,
	"done_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_counts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"folder_node_id" uuid,
	"owner_principal_id" uuid,
	"status" text NOT NULL,
	"kind" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "memory_counts_status_check" CHECK ("status" in ('unreviewed', 'accepted', 'rejected', 'retired', 'archived')),
	CONSTRAINT "memory_counts_kind_check" CHECK ("kind" in ('fact', 'decision', 'preference', 'procedure', 'correction', 'event', 'opinion'))
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "agents_may_widen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_count_fills" ADD CONSTRAINT "memory_count_fills_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_counts" ADD CONSTRAINT "memory_counts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_counts_place_idx" ON "memory_counts" USING btree ("workspace_id","folder_node_id");