-- The sessions of a workspace that are there now (DEV-33769). GET agent-sessions starts from them
-- (packages/domain/src/messages/find.ts), its condition the one below word for word, and joins
-- their sub-agents by root_id. Rows of ended sessions stay, so without it a find reads all there
-- ever were. A line that says every 5 minutes that its session is there moves one entry.
--
-- "if not exists" makes every later run a no-op, as in 303-memories-created.sql, and
-- onebrain_deploy.index refuses to build it here once the table is large.
select onebrain_deploy.index($ddl$
create index if not exists agent_sessions_live_idx on agent_sessions (workspace_id, seen_at)
  where id = root_id and state <> 'ended'
$ddl$);

-- The newest of them in the order of findSessions, of one state: of everybody, of one repository and
-- of one person. A session asks once who else is at work and gets ten, and read all that were there
-- for them (DEV-37310). The state stands before the order: asked who is at work, the sessions that
-- wait for their person are not read, where each was looked at for a sub-agent that works (408,620
-- pages for 100,000 of them). Then the 11 minutes in which the session was last seen (seen_slot,
-- below): who is there now was seen in this slot or the one before, and find asks for those two.
-- Nothing ends a session that is gone, and no row is deleted: in the order of the start alone, each
-- of them was walked on the way to the newest that are there (6,323 pages beside 100,000 that went
-- while they worked, DEV-38286). `seen_at` last, so that one of the slot before that is gone costs
-- an entry here and no row.
-- - The first two hold no private session and none of a key for one folder. Those show to their
--   person's own agents alone (the policy of agent_sessions, sql/420-agent-messages.sql), so anybody
--   else read each of them to leave it out.
-- - The third holds every session of a person, the repository last: who may find only its own, with
--   a key for one folder, reads no session of a teammate (611,387 pages for 100,000 of them).
-- - The fourth holds the sub-agents that work: a session that waits can have one, and is found from it.
-- They are not built in this file: the migrate step builds them itself, beside reads and writes and
-- after everything else (BESIDE_INDEXES and buildBeside in src/migrate.ts, which hold their
-- statements), at any number of rows and with nobody's hand. Built here, they held up every write to
-- agent_sessions until the sql/ files were done, and above 100,000 rows onebrain_deploy.index refused
-- each in turn, so that a deploy stopped four times (DEV-37310, the second review).
--   agent_sessions_newest_idx        (workspace_id, state, seen_slot, started_at desc, id, seen_at)
--                                    where id = root_id and state <> 'ended' and not private and not limited
--   agent_sessions_repo_newest_idx   (workspace_id, repo, state, seen_slot, started_at desc, id, seen_at)
--                                    the same sessions
--   agent_sessions_person_newest_idx (workspace_id, person_id, state, seen_slot, started_at desc, id, seen_at, repo)
--                                    where id = root_id and state <> 'ended'
--   agent_sessions_below_idx         (workspace_id, person_id, root_id)
--                                    where state = 'working' and id <> root_id

-- agent_sessions.seen_slot (migration 0067, DEV-38286): the 11 minutes in which a session was last
-- seen, counted from 1970, written with every seen_at, whoever writes it: the version that ran
-- before this column too, while a deploy is under way. A column and no expression in the indexes:
-- under the policy of agent_sessions Postgres takes a condition into an index only when nothing in
-- it can fail, which holds for comparing two numbers and for no reckoning with a time, so an index
-- on the expression was built and never asked (12,445 pages for the ten newest of 100,000). The API
-- may not write the column itself (its grant names the columns it updates, 420-agent-messages.sql),
-- and what it gives a new row is written over here. A row last seen before the column has none:
-- the migrate step fills those of the last hour once (SEEN_SLOT in src/migrate.ts), and an older
-- one is not there until it is seen again.
create or replace function agent_seen_slot() returns trigger language plpgsql as $$
begin
  new.seen_slot := floor(extract(epoch from new.seen_at) / 660);
  return new;
end $$;
revoke execute on function agent_seen_slot() from public;

select onebrain_deploy.trigger('agent_sessions', 'agent_sessions_seen_slot', $ddl$
create trigger agent_sessions_seen_slot before insert or update of seen_at on agent_sessions
  for each row execute function agent_seen_slot()
$ddl$);
