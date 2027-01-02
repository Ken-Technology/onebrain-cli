CREATE TABLE "github_accounts" (
	"principal_id" uuid PRIMARY KEY NOT NULL,
	"github_id" bigint NOT NULL,
	"login" text,
	"linked_in" uuid,
	"linked_by" uuid,
	"used_at" timestamp with time zone,
	"asked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_accounts_githubId_unique" UNIQUE("github_id")
);
--> statement-breakpoint
CREATE TABLE "ways_in_asked" (
	"principal_id" uuid NOT NULL,
	"way" text NOT NULL,
	"value" text NOT NULL,
	"login" text,
	"asked_in" uuid NOT NULL,
	"asked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ways_in_asked_principal_id_way_pk" PRIMARY KEY("principal_id","way"),
	CONSTRAINT "ways_in_asked_way_check" CHECK ("way" in ('github', 'email'))
);
--> statement-breakpoint
ALTER TABLE "principals" ADD COLUMN "signed_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_accounts" ADD CONSTRAINT "github_accounts_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_accounts" ADD CONSTRAINT "github_accounts_linked_in_workspaces_id_fk" FOREIGN KEY ("linked_in") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_accounts" ADD CONSTRAINT "github_accounts_linked_by_principals_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."principals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ways_in_asked" ADD CONSTRAINT "ways_in_asked_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ways_in_asked" ADD CONSTRAINT "ways_in_asked_asked_in_workspaces_id_fk" FOREIGN KEY ("asked_in") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ways_in_asked" ADD CONSTRAINT "ways_in_asked_asked_by_principals_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."principals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_accounts_linked_in_idx" ON "github_accounts" USING btree ("linked_in");--> statement-breakpoint
CREATE INDEX "github_accounts_linked_by_idx" ON "github_accounts" USING btree ("linked_by");--> statement-breakpoint
CREATE INDEX "ways_in_asked_asked_in_idx" ON "ways_in_asked" USING btree ("asked_in");--> statement-breakpoint
CREATE INDEX "ways_in_asked_asked_by_idx" ON "ways_in_asked" USING btree ("asked_by");--> statement-breakpoint
-- Who signed in with GitHub before this table: GitHub proved an address of theirs then.
INSERT INTO "github_accounts" ("principal_id", "github_id", "used_at")
SELECT "id", substr("subject", 8)::bigint, now() FROM (
	SELECT "id", "subject" FROM "principals" WHERE "kind" = 'user'
	UNION ALL SELECT "principal_id", "subject" FROM "principal_subjects"
) AS "signed_in" WHERE "subject" ~ '^github\|[0-9]{1,15}$'
ON CONFLICT DO NOTHING;
