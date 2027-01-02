-- No talk needs a person (428-agent-summaries.sql). The rows still marked so are settled here, as the job of
-- every minute let them go: with a question open the talk gets a new line, else it keeps its own, and a
-- claimed approval stays marked. Safe to run again: it finds none then. A server from before 428 that
-- upgrades straight to this can mark one more while it still runs: that talk leaves needs with its next
-- summary.
update agent_talks k
   set state = case when k.asked_at is not null then 'open' else 'settled' end, state_at = now(),
       unsummarized = case when k.asked_at is not null then greatest(k.unsummarized, 1) else k.unsummarized end,
       needs_why = case when k.needs_why = 'approval' then k.needs_why end,
       needs_person_id = null, question_enc = null, options_enc = null
 where k.state = 'needs';

-- A reader who may not read a talk's newest message keeps what they last saw, and needs goes from that too.
-- Its time is that of the newest message they may read, which tells nothing of a hidden one.
update agent_talk_jobs set seen_state = 'open', seen_state_at = coalesce(seen_at, seen_state_at)
 where seen_state = 'needs';
