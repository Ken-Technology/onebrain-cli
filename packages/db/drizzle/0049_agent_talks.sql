-- Added by hand (DEV-33588): every lock 0049 to 0057 need on a table that is in use, all of them or
-- none, as 0043 does it for itself and the four after it. Drizzle runs all nine in one transaction.
-- Taken statement by statement it held agent_messages while it waited for agent_sessions and, in 0056,
-- for workspaces, and a request that had read one of those and came to the messages was ended as a
-- deadlock with it. Only the first table is waited for 200 ms, each later one 50 ms, so a try ends well
-- before Postgres looks for a deadlock (1 s) and lets go of what it took. The next one begins with the
-- table this one did not get. A deploy that comes from 0043 already holds loop_settings, memories and
-- more (0044 to 0047), and one that comes from 0047 holds workspaces (0048), which every request reads.
-- It would go on holding them between the tries: there it is one try, as in 0045, and then the whole
-- step starts over. After 0043 in the same deploy nobody else sees the agent tables yet. After these
-- locks the nine wait for nothing.
DO $$
DECLARE
  v_timeout text := current_setting('lock_timeout');
  v_holds boolean := EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND granted
                               AND relation IN ('loop_settings'::regclass, 'workspaces'::regclass)
                               AND mode = 'AccessExclusiveLock');
  v_until timestamptz := clock_timestamp() + CASE WHEN v_holds THEN interval '0' ELSE interval '15 seconds' END;
  v_tables text[] := ARRAY['workspaces', 'agent_sessions', 'agent_messages', 'agent_files'];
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
CREATE TABLE "agent_board_visits" (
	"workspace_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"brief_enc" "bytea",
	"brief_since" timestamp with time zone,
	"brief_at" timestamp with time zone,
	"brief_messages" integer,
	CONSTRAINT "agent_board_visits_workspace_id_person_id_pk" PRIMARY KEY("workspace_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "agent_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"messages" integer DEFAULT 0 NOT NULL,
	"notes" integer DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_note_at" timestamp with time zone,
	"open_messages" integer DEFAULT 0 NOT NULL,
	"open_notes" integer DEFAULT 0 NOT NULL,
	"open_last_at" timestamp with time zone,
	"open_last_note_at" timestamp with time zone,
	"access_checked_at" timestamp with time zone,
	"label_enc" "bytea",
	"title_enc" "bytea",
	"now_enc" "bytea",
	"summary_enc" "bytea",
	"summary_messages" integer,
	"summary_open" boolean DEFAULT false NOT NULL,
	"unsummarized" integer DEFAULT 0 NOT NULL,
	"summarized_at" timestamp with time zone,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agent_jobs_workspace_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "agent_message_words" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"finds" text NOT NULL,
	"found_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"audience_id" uuid NOT NULL,
	"person_ids" uuid[] NOT NULL,
	"access_keys" uuid[],
	"access_checked_at" timestamp with time zone,
	"stems" "tsvector" NOT NULL,
	CONSTRAINT "agent_message_words_finds_check" CHECK ("finds" in ('talk', 'job', 'note'))
);
--> statement-breakpoint
CREATE TABLE "agent_talk_marks" (
	"workspace_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"talk_id" uuid NOT NULL,
	"done_at" timestamp with time zone,
	"starred_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	CONSTRAINT "agent_talk_marks_person_id_talk_id_pk" PRIMARY KEY("person_id","talk_id")
);
--> statement-breakpoint
CREATE TABLE "agent_talks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"audience_id" uuid NOT NULL,
	"crosses" boolean NOT NULL,
	"job_ids" uuid[] NOT NULL,
	"person_ids" uuid[] NOT NULL,
	"pair_low" uuid,
	"pair_high" uuid,
	"from_id" uuid,
	"text_hash" text,
	"access_keys" uuid[],
	"access_checked_at" timestamp with time zone,
	"messages" integer DEFAULT 0 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"asked_at" timestamp with time zone,
	"needs_person_id" uuid,
	"needs_why" text,
	"title_enc" "bytea",
	"detail_enc" "bytea",
	"question_enc" "bytea",
	"options_enc" "bytea",
	"unsummarized" integer DEFAULT 0 NOT NULL,
	"summarized_at" timestamp with time zone,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agent_talks_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "agent_talks_state_check" CHECK ("state" in ('open', 'needs', 'waiting', 'settled')),
	CONSTRAINT "agent_talks_needs_why_check" CHECK ("needs_why" in ('unanswered', 'disagreement', 'approval'))
);
--> statement-breakpoint
ALTER TABLE "agent_messages" DROP CONSTRAINT "agent_messages_from_check";--> statement-breakpoint
DROP INDEX "agent_messages_from_idx";--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "talk_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "audience_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "access_keys" uuid[];--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "access_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "by_person" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_board_visits" ADD CONSTRAINT "agent_board_visits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_session_fk" FOREIGN KEY ("workspace_id","id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_message_words" ADD CONSTRAINT "agent_message_words_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_talk_marks" ADD CONSTRAINT "agent_talk_marks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_talk_marks" ADD CONSTRAINT "agent_talk_marks_talk_fk" FOREIGN KEY ("workspace_id","talk_id") REFERENCES "public"."agent_talks"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_talks" ADD CONSTRAINT "agent_talks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_jobs_own_idx" ON "agent_jobs" USING btree ("workspace_id","person_id","last_note_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "notes" > 0;--> statement-breakpoint
CREATE INDEX "agent_jobs_open_idx" ON "agent_jobs" USING btree ("workspace_id","open_last_note_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "open_notes" > 0;--> statement-breakpoint
CREATE INDEX "agent_jobs_due_idx" ON "agent_jobs" USING btree ("workspace_id","last_at") WHERE "unsummarized" > 0;--> statement-breakpoint
CREATE INDEX "agent_message_words_time_idx" ON "agent_message_words" USING btree ("workspace_id","finds","at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_talk_marks_talk_idx" ON "agent_talk_marks" USING btree ("workspace_id","talk_id");--> statement-breakpoint
CREATE INDEX "agent_talk_marks_starred_idx" ON "agent_talk_marks" USING btree ("workspace_id","person_id","starred_at" DESC NULLS FIRST) WHERE "starred_at" is not null;--> statement-breakpoint
CREATE INDEX "agent_talks_list_idx" ON "agent_talks" USING btree ("workspace_id","audience_id","crosses","last_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_talks_needs_idx" ON "agent_talks" USING btree ("workspace_id","needs_person_id","last_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "state" = 'needs';--> statement-breakpoint
CREATE INDEX "agent_talks_waiting_idx" ON "agent_talks" USING btree ("workspace_id","last_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "state" = 'waiting';--> statement-breakpoint
CREATE INDEX "agent_talks_pair_idx" ON "agent_talks" USING btree ("pair_low","pair_high","last_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_talks_from_idx" ON "agent_talks" USING btree ("from_id","first_at" DESC NULLS FIRST) WHERE "text_hash" is not null;--> statement-breakpoint
CREATE INDEX "agent_talks_asked_idx" ON "agent_talks" USING btree ("workspace_id","asked_at") WHERE "asked_at" is not null;--> statement-breakpoint
CREATE INDEX "agent_talks_due_idx" ON "agent_talks" USING btree ("workspace_id","last_at") WHERE "unsummarized" > 0;--> statement-breakpoint
CREATE INDEX "agent_talks_in_idx" ON "agent_talks" USING gin ("job_ids","person_ids") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "agent_messages_to_idx" ON "agent_messages" USING btree ("to_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_messages_talk_idx" ON "agent_messages" USING btree ("talk_id","created_at","id");--> statement-breakpoint
CREATE INDEX "agent_messages_routine_idx" ON "agent_messages" USING btree ("job_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_messages_asked_idx" ON "agent_messages" USING btree ("talk_id","created_at") WHERE "kind" = 'question' and "answered_at" is null;--> statement-breakpoint
CREATE INDEX "agent_sessions_job_idx" ON "agent_sessions" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "agent_messages_from_idx" ON "agent_messages" USING btree ("from_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_from_check" CHECK (("kind" = 'notice' or "by_person") = ("from_id" is null));--> statement-breakpoint
-- Added by hand: what sql/424, 425 and 427 keep on 0043's two tables, which stay as the one place that
-- says what these are for, and find them here. Built there, the sql/ step held agent_sessions from its
-- first index to its commit, and a request that had read the messages and then wrote its session waited
-- for it while the step came to the messages: one of the two was ended as a deadlock.
CREATE INDEX "agent_sessions_live_idx" ON "agent_sessions" USING btree ("workspace_id","seen_at") WHERE "id" = "root_id" and "state" <> 'ended';--> statement-breakpoint
CREATE INDEX "agent_messages_unchecked_idx" ON "agent_messages" USING btree ("workspace_id","created_at") WHERE "access_keys" is not null and "access_checked_at" is null and "text_enc" is not null;--> statement-breakpoint
CREATE INDEX "agent_messages_checking_idx" ON "agent_messages" USING btree ("workspace_id","created_at") WHERE "state" = 'checking';--> statement-breakpoint
CREATE INDEX "agent_messages_text_idx" ON "agent_messages" USING btree ("workspace_id","created_at") WHERE "text_enc" is not null;