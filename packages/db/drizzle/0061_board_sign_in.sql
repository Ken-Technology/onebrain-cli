CREATE TABLE "board_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_hash" text NOT NULL,
	"user_hash" text NOT NULL,
	"principal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "board_codes_deviceHash_unique" UNIQUE("device_hash"),
	CONSTRAINT "board_codes_userHash_unique" UNIQUE("user_hash")
);
--> statement-breakpoint
CREATE TABLE "board_sign_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"principal_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "board_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sign_in" uuid NOT NULL,
	"kind" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "board_tokens_tokenHash_unique" UNIQUE("token_hash"),
	CONSTRAINT "board_tokens_kind_check" CHECK ("kind" in ('access', 'refresh'))
);
--> statement-breakpoint
ALTER TABLE "board_codes" ADD CONSTRAINT "board_codes_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_sign_ins" ADD CONSTRAINT "board_sign_ins_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_tokens" ADD CONSTRAINT "board_tokens_sign_in_board_sign_ins_id_fk" FOREIGN KEY ("sign_in") REFERENCES "public"."board_sign_ins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_codes_principal_idx" ON "board_codes" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "board_sign_ins_principal_idx" ON "board_sign_ins" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "board_tokens_sign_in_idx" ON "board_tokens" USING btree ("sign_in");