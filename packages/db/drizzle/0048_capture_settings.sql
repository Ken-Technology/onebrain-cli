-- Added by hand (DEV-34294): the lock this migration needs on workspaces, which every request reads. A
-- server that has 0043 and not 0044 runs this one with those, in one transaction, and then the deploy
-- already holds loop_settings (0044), the tables of the rules and memories (0045, 0046) and those of
-- sign-in (0047). A request that has read workspaces and asks for one of them would be ended as a
-- deadlock if this waited as long as lock_timeout. So there one try of 200 ms, as in 0045 and 0046, and
-- when workspaces is not free the whole step gives up everything it took, and migrate.ts starts it over
-- after a wait. On its own it holds nothing yet, and waits as any migration does. After 0038 or 0043
-- workspaces is held already.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_locks
                  WHERE pid = pg_backend_pid() AND relation = 'public.loop_settings'::regclass
                    AND mode = 'AccessExclusiveLock' AND granted) THEN
    RETURN;
  END IF;
  PERFORM set_config('lock_timeout', '200ms', true);
  LOCK TABLE "workspaces" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', v_timeout, true);
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  -- migrate.ts starts the step over after this code, and waits longer first.
  RAISE EXCEPTION 'workspaces was not free' USING ERRCODE = '55P03';
END $$;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "capture_sessions" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "capture_quiet_minutes" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_capture_sessions_check" CHECK ("capture_sessions" in ('person', 'all'));--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_capture_quiet_minutes_check" CHECK ("capture_quiet_minutes" between 1 and 43200);