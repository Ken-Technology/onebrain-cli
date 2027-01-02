-- Added by hand (DEV-32571): every lock 0038 to 0047 need on a table that is in use, all of them or
-- none, as 0036 does it for itself and 0037. Drizzle runs all of them in one transaction, so taken
-- statement by statement it held chunks while it waited for loop_settings, and a loop transaction,
-- which reads loop_settings (loop_agent_id()) and then chunks, was ended as a deadlock with it. So
-- did one that had read agent_keys and then wrote it: 0039 takes a weaker lock there than 0040. And
-- one that had read workspaces and then came to chunks: 0043 adds a column to workspaces (DEV-33603).
-- And 0046 never got memories: every save writes there first and then comes to a table held here.
-- Only the first table is waited for 200 ms, each later one 50 ms, so a try ends well before
-- Postgres looks for a deadlock (1 s) and lets go of what it took. The next one begins with the
-- table this one did not get. After these locks the ten migrations wait for nothing, and none of
-- their statements reads or rewrites a table in use.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
  v_until timestamptz := clock_timestamp() + interval '15 seconds';
  v_tables text[] := ARRAY['chunks', 'loop_settings', 'agent_keys', 'model_usage', 'access_rules',
                           'principals', 'workspaces', 'memories', 'access_rule_hits', 'invites',
                           'web_sessions'];
  v_table text;
  v_wait text;
BEGIN
  LOOP
    BEGIN
      v_wait := '200ms';
      FOREACH v_table IN ARRAY v_tables LOOP
        PERFORM set_config('lock_timeout', v_wait, true);
        -- The new tables' foreign keys need no more than this on principals, which they only point to.
        EXECUTE format('LOCK TABLE %I IN %s MODE', v_table,
          CASE WHEN v_table = 'principals' THEN 'SHARE ROW EXCLUSIVE' ELSE 'ACCESS EXCLUSIVE' END);
        v_wait := '50ms';
      END LOOP;
      PERFORM set_config('lock_timeout', v_timeout, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      -- migrate.ts starts the step over after this code, and waits longer first.
      IF clock_timestamp() >= v_until THEN
        RAISE EXCEPTION '% were never free together', array_to_string(v_tables, ', ')
          USING ERRCODE = '55P03';
      END IF;
      v_tables := array_prepend(v_table, array_remove(v_tables, v_table));
    END;
    PERFORM pg_sleep(0.02 * random());
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "access_keys" uuid[];
