-- Added by hand (DEV-32571): every lock 0043 to 0047 need on a table that is in use, all of them or
-- none, as 0038 does it for itself and these. A server that has 0042 and not this one runs the five in
-- one transaction. Taken one by one it held workspaces while it waited for memories, and never got
-- them: every save writes there first and then comes to workspaces. The same goes for whoever has read
-- loop_settings or invites. Only the first table is waited for 200 ms, each later one 50 ms, so a try
-- ends well before Postgres looks for a deadlock (1 s) and lets go of what it took. The next one begins
-- with the table this one did not get. After 0038 in the same deploy all of them are held already.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
  v_until timestamptz := clock_timestamp() + interval '15 seconds';
  v_tables text[] := ARRAY['memories', 'loop_settings', 'access_rules', 'access_rule_hits', 'invites',
                           'web_sessions', 'workspaces'];
  v_table text;
  v_wait text;
BEGIN
  LOOP
    BEGIN
      v_wait := '200ms';
      FOREACH v_table IN ARRAY v_tables LOOP
        PERFORM set_config('lock_timeout', v_wait, true);
        EXECUTE format('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', v_table);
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
CREATE TABLE "agent_files" (
	"workspace_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"path_hash" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_files_session_id_path_hash_pk" PRIMARY KEY("session_id","path_hash")
);
--> statement-breakpoint
CREATE TABLE "agent_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"from_id" uuid,
	"from_person_id" uuid NOT NULL,
	"to_id" uuid NOT NULL,
	"to_person_id" uuid NOT NULL,
	"about_id" uuid,
	"ref" text,
	"reply_to" uuid,
	"text_enc" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	CONSTRAINT "agent_messages_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "agent_messages_ref_unique" UNIQUE("workspace_id","to_id","ref"),
	CONSTRAINT "agent_messages_kind_check" CHECK ("kind" in ('note', 'question', 'answer', 'notice')),
	CONSTRAINT "agent_messages_state_check" CHECK ("state" in ('checking', 'ready', 'delivered', 'refused')),
	CONSTRAINT "agent_messages_question_check" CHECK ("kind" <> 'question' or "ref" is not null),
	CONSTRAINT "agent_messages_answer_check" CHECK ("kind" <> 'answer' or "reply_to" is not null),
	CONSTRAINT "agent_messages_from_check" CHECK (("kind" = 'notice') = ("from_id" is null))
);
--> statement-breakpoint
CREATE TABLE "agent_overlaps" (
	"workspace_id" uuid NOT NULL,
	"first_id" uuid NOT NULL,
	"second_id" uuid NOT NULL,
	"path_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_overlaps_first_id_second_id_path_hash_pk" PRIMARY KEY("first_id","second_id","path_hash"),
	CONSTRAINT "agent_overlaps_order_check" CHECK ("first_id" < "second_id")
);
--> statement-breakpoint
CREATE TABLE "agent_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"address" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"root_id" uuid NOT NULL,
	"parent_id" uuid,
	"harness" text NOT NULL,
	"client_session" text NOT NULL,
	"client_agent" text DEFAULT '' NOT NULL,
	"repo" text,
	"branch" text,
	"task_enc" "bytea",
	"private" boolean DEFAULT false NOT NULL,
	"limited" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'working' NOT NULL,
	"last_sub" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "agent_sessions_address_unique" UNIQUE("workspace_id","address"),
	CONSTRAINT "agent_sessions_client_unique" UNIQUE("workspace_id","principal_id","harness","client_session","client_agent"),
	CONSTRAINT "agent_sessions_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "agent_sessions_person_unique" UNIQUE("workspace_id","id","person_id"),
	CONSTRAINT "agent_sessions_harness_check" CHECK ("harness" in ('claude-code', 'codex', 'cursor', 'gemini', 'other')),
	CONSTRAINT "agent_sessions_state_check" CHECK ("state" in ('working', 'idle', 'ended'))
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "agent_messages" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_files" ADD CONSTRAINT "agent_files_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_files" ADD CONSTRAINT "agent_files_session_fk" FOREIGN KEY ("workspace_id","session_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_from_fk" FOREIGN KEY ("workspace_id","from_id","from_person_id") REFERENCES "public"."agent_sessions"("workspace_id","id","person_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_to_fk" FOREIGN KEY ("workspace_id","to_id","to_person_id") REFERENCES "public"."agent_sessions"("workspace_id","id","person_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_reply_fk" FOREIGN KEY ("workspace_id","reply_to") REFERENCES "public"."agent_messages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_overlaps" ADD CONSTRAINT "agent_overlaps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_overlaps" ADD CONSTRAINT "agent_overlaps_first_fk" FOREIGN KEY ("workspace_id","first_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_overlaps" ADD CONSTRAINT "agent_overlaps_second_fk" FOREIGN KEY ("workspace_id","second_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_root_fk" FOREIGN KEY ("workspace_id","root_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_files_path_idx" ON "agent_files" USING btree ("workspace_id","path_hash");--> statement-breakpoint
CREATE INDEX "agent_messages_ready_idx" ON "agent_messages" USING btree ("to_id") WHERE "state" = 'ready';--> statement-breakpoint
CREATE INDEX "agent_messages_from_idx" ON "agent_messages" USING btree ("from_id");--> statement-breakpoint
CREATE INDEX "agent_messages_created_idx" ON "agent_messages" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_messages_reply_idx" ON "agent_messages" USING btree ("reply_to");--> statement-breakpoint
CREATE INDEX "agent_overlaps_second_idx" ON "agent_overlaps" USING btree ("workspace_id","second_id");--> statement-breakpoint
CREATE INDEX "agent_sessions_repo_idx" ON "agent_sessions" USING btree ("workspace_id","repo");--> statement-breakpoint
CREATE INDEX "agent_sessions_root_idx" ON "agent_sessions" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "agent_sessions_parent_idx" ON "agent_sessions" USING btree ("parent_id");