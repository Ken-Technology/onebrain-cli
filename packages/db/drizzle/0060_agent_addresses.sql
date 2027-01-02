-- Added by hand (DEV-34828): every lock this migration needs on a table that is in use, all of them or
-- none, as 0049 does it. Taken statement by statement it held agent_sessions, for the new column, while
-- it waited for workspaces and principals, which the foreign keys of the new table lock against writes:
-- a request that had written one of those and came to agent_sessions was ended as a deadlock with it.
-- Only the first table is waited for 200 ms, each later one 50 ms, so a try ends well before Postgres
-- looks for a deadlock (1 s) and lets go of what it took. The next one begins with the table this one
-- did not get. The tries go on for as long as one lock may be waited for (lock_timeout, which
-- migrate.ts sets), and then the step gives up as any migration does, and migrate.ts starts it over
-- after a wait. A deploy that runs migrations before this one in the same transaction already holds
-- their tables (0058 holds agent_messages), and would go on holding them between the tries: there it
-- is one try. After these locks the migration waits for nothing.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
  v_holds boolean := EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND granted
                               AND locktype = 'relation' AND mode = 'AccessExclusiveLock');
  -- 0 is no limit on a lock wait: 15 seconds of tries then, as in 0049.
  v_until timestamptz := clock_timestamp() + CASE WHEN v_holds THEN interval '0'
                                                  WHEN v_timeout::interval > interval '0' THEN v_timeout::interval
                                                  ELSE interval '15 seconds' END;
  v_tables text[] := ARRAY['agent_sessions', 'principals', 'workspaces'];
  v_table text;
  v_wait text;
BEGIN
  LOOP
    BEGIN
      v_wait := '200ms';
      FOREACH v_table IN ARRAY v_tables LOOP
        PERFORM set_config('lock_timeout', v_wait, true);
        -- The column needs the table to itself. A foreign key only keeps writers out of what it names.
        EXECUTE format('LOCK TABLE %I IN %s MODE', v_table,
                       CASE v_table WHEN 'agent_sessions' THEN 'ACCESS EXCLUSIVE' ELSE 'SHARE ROW EXCLUSIVE' END);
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
CREATE TABLE "agent_address_past" (
	"workspace_id" uuid NOT NULL,
	"address" text NOT NULL,
	"owner_id" uuid,
	"freed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_address_past_workspace_id_address_pk" PRIMARY KEY("workspace_id","address")
);
--> statement-breakpoint
CREATE TABLE "agent_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"address" text NOT NULL,
	"principal_id" uuid,
	"session_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_addresses_address_unique" UNIQUE("workspace_id","address"),
	CONSTRAINT "agent_addresses_principal_unique" UNIQUE("principal_id","workspace_id"),
	CONSTRAINT "agent_addresses_session_unique" UNIQUE("workspace_id","session_id"),
	CONSTRAINT "agent_addresses_address_check" CHECK ("address" ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' and length("address") between 3 and 32 and (length("address") > 6 or position('-' in "address") > 0))
);
--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "fixed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_address_past" ADD CONSTRAINT "agent_address_past_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_addresses" ADD CONSTRAINT "agent_addresses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_addresses" ADD CONSTRAINT "agent_addresses_principal_id_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_addresses" ADD CONSTRAINT "agent_addresses_session_fk" FOREIGN KEY ("workspace_id","session_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;