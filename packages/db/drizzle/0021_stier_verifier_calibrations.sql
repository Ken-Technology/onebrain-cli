CREATE TABLE "verifier_calibrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint" text NOT NULL,
	"model" text NOT NULL,
	"precision" real NOT NULL,
	"items" integer NOT NULL,
	"calls" integer NOT NULL,
	"input_tokens" integer NOT NULL,
	"cached_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_microusd" bigint NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "verifier_calibrations_newest_idx" ON "verifier_calibrations" USING btree ("endpoint","model","measured_at");