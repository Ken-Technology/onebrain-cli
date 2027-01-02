-- Added by hand (DEV-32571): every lock this migration and 0037 need on a table that is in use, all
-- of them or none. Drizzle runs both in one transaction, so taken statement by statement it held
-- memories while it waited for principals, and a loop transaction, which reads principals and then
-- memories, was ended as a deadlock with it. No order is right: a list of memories reads them the
-- other way round. So a try gives up after 0.7 s in all, before Postgres looks for a deadlock (1 s),
-- which lets go of what it took, and starts over a moment later. After these locks the two
-- migrations wait for nothing, and none of their statements reads or rewrites a table in use.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..30 LOOP
    BEGIN
      SET LOCAL lock_timeout = '500ms';
      LOCK TABLE "memories" IN ACCESS EXCLUSIVE MODE;
      SET LOCAL lock_timeout = '100ms';
      LOCK TABLE "principals" IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE "workspaces" IN SHARE ROW EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', v_timeout, true);
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_sleep(0.2 + 0.3 * random());
    END;
  END LOOP;
  -- migrate.ts starts the step over after this code, and waits longer first.
  RAISE EXCEPTION 'memories, principals and workspaces were never free together' USING ERRCODE = '55P03';
END $$;
--> statement-breakpoint
CREATE TABLE "access_rule_hits" (
	"rule_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"covered" boolean NOT NULL,
	"sampled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_rule_hits_rule_id_memory_id_pk" PRIMARY KEY("rule_id","memory_id")
);
--> statement-breakpoint
CREATE TABLE "access_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"sentence_enc" "bytea" NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"principal_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"group_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"previewed_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	CONSTRAINT "access_rules_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "access_rules_state_check" CHECK ("state" in ('draft', 'active', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"principal_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"secret_hash" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "invites_secretHash_unique" UNIQUE("secret_hash"),
	CONSTRAINT "invites_kind_check" CHECK ("kind" in ('connect', 'page'))
);
--> statement-breakpoint
CREATE TABLE "memory_access" (
	"memory_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"person_id" uuid,
	"state" text NOT NULL,
	"rule_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"overruled_rules" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_access_state_check" CHECK ("state" in ('pending', 'unsure', 'ruled', 'overruled'))
);
--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "access_keys" uuid[];--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD CONSTRAINT "access_rule_hits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD CONSTRAINT "access_rule_hits_rule_fk" FOREIGN KEY ("workspace_id","rule_id") REFERENCES "public"."access_rules"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD CONSTRAINT "access_rule_hits_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_rules" ADD CONSTRAINT "access_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_access" ADD CONSTRAINT "memory_access_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_access" ADD CONSTRAINT "memory_access_memory_fk" FOREIGN KEY ("workspace_id","memory_id") REFERENCES "public"."memories"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_rule_hits_memory_idx" ON "access_rule_hits" USING btree ("workspace_id","memory_id");--> statement-breakpoint
CREATE INDEX "invites_workspace_idx" ON "invites" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "invites_principal_idx" ON "invites" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "memory_access_state_idx" ON "memory_access" USING btree ("workspace_id","state","created_at");