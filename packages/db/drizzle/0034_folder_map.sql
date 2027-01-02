CREATE TABLE "folder_map_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"folder_node_id" uuid NOT NULL,
	"description_enc" "bytea" NOT NULL,
	"repos" text[] DEFAULT '{}'::text[] NOT NULL,
	"similarity" boolean DEFAULT true NOT NULL,
	"described_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "folder_map_entries_folder_unique" UNIQUE("workspace_id","folder_node_id"),
	CONSTRAINT "folder_map_entries_workspace_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "folder_maps" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"landing_node_id" uuid,
	"similarity" boolean DEFAULT false NOT NULL,
	"floor" real,
	"margin" real,
	"tuned_model_id" text,
	"tuned_at" timestamp with time zone,
	"tune_precision" real,
	"tune_coverage" real,
	"tune_sample" integer DEFAULT 0 NOT NULL,
	"tune_routed" integer DEFAULT 0 NOT NULL,
	"tune_reason" text,
	"tune_folders" jsonb,
	"profiles_at" timestamp with time zone,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "folder_profiles" (
	"entry_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"description_vec" halfvec(1024),
	"described_at" timestamp with time zone,
	"centroid" halfvec(1024),
	"memory_count" integer DEFAULT 0 NOT NULL,
	"pickable" boolean DEFAULT false NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_routes" (
	"memory_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"folder_node_id" uuid NOT NULL,
	"route" text NOT NULL,
	"why" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_routes_route_check" CHECK ("route" in ('repo', 'similarity', 'landing', 'stayed')),
	CONSTRAINT "memory_routes_why_check" CHECK ("why" in ('no_write', 'prefix', 'readers', 'unknown')),
	CONSTRAINT "memory_routes_stayed_check" CHECK (("memory_routes"."route" = 'stayed') = ("memory_routes"."why" is not null))
);
--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "repo" text;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "captured_prefix" text;--> statement-breakpoint
ALTER TABLE "folder_map_entries" ADD CONSTRAINT "folder_map_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_map_entries" ADD CONSTRAINT "folder_map_entries_node_fk" FOREIGN KEY ("workspace_id","folder_node_id") REFERENCES "public"."nodes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_maps" ADD CONSTRAINT "folder_maps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_profiles" ADD CONSTRAINT "folder_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_profiles" ADD CONSTRAINT "folder_profiles_entry_fk" FOREIGN KEY ("workspace_id","entry_id") REFERENCES "public"."folder_map_entries"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_routes" ADD CONSTRAINT "memory_routes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_routes" ADD CONSTRAINT "memory_routes_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "folder_profiles_workspace_idx" ON "folder_profiles" USING btree ("workspace_id","entry_id");--> statement-breakpoint
CREATE INDEX "memory_routes_created_idx" ON "memory_routes" USING btree ("workspace_id","created_at");