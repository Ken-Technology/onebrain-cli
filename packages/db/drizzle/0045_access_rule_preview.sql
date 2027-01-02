-- Added by hand (DEV-32619): the locks this migration needs on two tables that are in use, both or
-- neither. Deleting a memory reaches access_rule_hits too. Drizzle runs every waiting migration in
-- one transaction, so when this one runs the deploy already holds loop_settings (0044). Where 0038
-- or 0043 waits as well, that one took these two with everything else. A request that holds one of
-- these two and then asks for loop_settings would be ended as a deadlock if this waited for longer
-- than a moment, and a retry here would go on holding what the earlier migrations took. So one try, 200 ms for access_rules and 50 ms for access_rule_hits, in the order
-- every loop job takes them: loop_settings and principals first (loop_agent_id()), then memories
-- and chunks, then the rules and their verdicts. When either is not free, the whole step gives up
-- everything it took, and migrate.ts starts it over after a wait.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '200ms', true);
  LOCK TABLE "access_rules" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', '50ms', true);
  LOCK TABLE "access_rule_hits" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', v_timeout, true);
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  -- migrate.ts starts the step over after this code, and waits longer first.
  RAISE EXCEPTION 'access_rules and access_rule_hits were not free together' USING ERRCODE = '55P03';
END $$;
--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD COLUMN "unsure" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "preview_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "preview_reach" integer[];--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "sampled_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "embedder_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "walked_at" timestamp with time zone;