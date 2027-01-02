CREATE TABLE "principal_subjects" (
	"subject" text PRIMARY KEY NOT NULL,
	"principal_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "principals" ADD COLUMN "added_again_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "principal_subjects" ADD CONSTRAINT "principal_subjects_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "principal_subjects_provider_idx" ON "principal_subjects" USING btree ("principal_id",split_part("subject", '|', 1));