-- Added by hand (DEV-32619): the locks this migration needs on tables that are in use, all or none, as
-- 0045 does it for its two. When they run together the deploy already holds loop_settings (0044) and
-- the rules' tables (0045), and a loop transaction that reads memories asks for those next: were
-- memories waited for as long as lock_timeout, one of the two would be ended as a deadlock. So one try,
-- 200 ms for memories and 50 ms for the others, and when one is not free the whole step gives up
-- everything it took, and migrate.ts starts it over after a wait. Nothing here reads or rewrites a row.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '200ms', true);
  LOCK TABLE "memories" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', '50ms', true);
  LOCK TABLE "access_rules" IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE "access_rule_hits" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', v_timeout, true);
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  -- migrate.ts starts the step over after this code, and waits longer first.
  RAISE EXCEPTION 'memories and the tables of the access rules were not free together' USING ERRCODE = '55P03';
END $$;
--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD COLUMN "distance" double precision;--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD COLUMN "quick" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "access_rule_hits" ADD COLUMN "again" boolean;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "preview_distance" double precision;--> statement-breakpoint
ALTER TABLE "access_rules" ADD COLUMN "walk_after" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_rules" DROP COLUMN "preview_reach";