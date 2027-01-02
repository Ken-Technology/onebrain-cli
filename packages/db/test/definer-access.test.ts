// DEV-33138: the whole class, held by the catalog. A security definer function runs as the owner, so
// the policies on memories and chunks (371-access-keys.sql) do not bind it. Whatever onebrain_app may
// run that way, and whatever such a function calls, either tests access keys as chunks_matching does
// (373-access-definers.sql: a row counts when its keys are null or the caller holds them all), or
// stands in EXEMPT below with one sentence on why it need not. A new function that reads memories
// fails here until its author does one of the two.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
/** What READERS answers: the catalog does not change between the tests. */
let readers: Reader[];

beforeAll(async () => {
  database = await createTestDatabase();
  const admin = database.connect('admin');
  readers = [...(await admin.$client.unsafe<Reader[]>(READERS))];
});
afterAll(() => database?.drop());

/**
 * Every function that reads a memory's rows, or rows that come from them, as the owner for the app:
 * the definer functions onebrain_app may execute, and the functions those name, by their own bodies.
 *
 * What comes from a memory: memories, chunks and chunk_embeddings; a table or view with a memory_id,
 * a chunk_id or an access_keys column; one with a foreign key to any of those, or a view over one;
 * the counts kept of them (memory_counts, usage_events, item_usage); and ANALYZE's statistics, which
 * hold their words. Comments are left out of a body, strings are not: a statement a function builds
 * counts as one it runs.
 *
 * Every body is held against every name, 200,000 pairs, and each name is a pattern of its own to
 * compile: 5 seconds, and more than 30 on a busy CI runner. So a body that does not hold the name at
 * all is passed over first (strpos), in lower case like every name here.
 */
const READERS = `
with recursive guarded(name) as (
  (select unnest(array['memories', 'chunks', 'chunk_embeddings', 'memory_counts', 'usage_events',
                       'item_usage', 'pg_stats', 'pg_statistic'])
   union
   select a.attrelid::regclass::text from pg_attribute a join pg_class r on r.oid = a.attrelid
    where r.relnamespace = 'public'::regnamespace and r.relkind in ('r', 'p', 'v', 'm')
      and not a.attisdropped and a.attname in ('memory_id', 'chunk_id', 'access_keys'))
  union
  select dep.name from guarded g cross join lateral (
    select c.conrelid::regclass::text as name from pg_constraint c
     where c.contype = 'f' and c.connamespace = 'public'::regnamespace
       and c.confrelid = to_regclass('public.' || g.name)
    union all
    select rw.ev_class::regclass::text from pg_rewrite rw
      join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = rw.oid
                      and d.refclassid = 'pg_class'::regclass
     where d.refobjid = to_regclass('public.' || g.name) and rw.ev_class <> d.refobjid) dep
),
fn as (
  select p.oid, p.proname as name, p.prosecdef as definer,
         lower(regexp_replace(p.prosrc, '--[^\\n]*', '', 'g')) as code,
         has_function_privilege('onebrain_app', p.oid, 'execute') as app
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
),
reads as (
  select f.oid, array_agg(g.name order by g.name) as tables
    from fn f join guarded g
      on case when strpos(f.code, g.name) > 0 then f.code ~ ('\\m' || g.name || '\\M') end
   group by f.oid
),
calls as (
  select distinct f.oid as caller, c.oid as callee
    from fn f join fn c on c.oid <> f.oid
     and case when strpos(f.code, c.name) > 0 then f.code ~ ('\\m' || c.name || '\\s*\\(') end
),
reach(root, oid) as (
  select f.oid, f.oid from fn f where f.definer and f.app
  union
  select r.root, c.callee from reach r join calls c on c.caller = r.oid
)
select f.name, r.tables,
       f.code ~* 'access_keys[^;]{0,80}<@' and f.code ~* 'readable_access_keys\\(\\)' as keys,
       f.code ~* 'not\\s*\\(\\s*(coalesce\\s*\\(\\s*)?\\w+\\.access_keys[^;]{0,80}<@' as hidden
  from (select distinct oid from reach) reached
  join fn f on f.oid = reached.oid join reads r on r.oid = f.oid
 order by f.name`;

const ADMIN = 'Answers only to an admin of the access rules (access_rules_admin()), who decides ';
/** The readers that test no keys, each with why it need not. */
const EXEMPT: Record<string, string> = {
  // What the admin of the access rules sees of them: numbers, names of agents, ids for a count.
  access_rule_alone: `${ADMIN}what a rule hides; the app cannot call it.`,
  access_rule_preview: `${ADMIN}what a rule hides, and gets counts of what a draft would.`,
  access_unsure_seen:
    'The app cannot call it: for access_rule_preview alone, which gives an admin of the access rules two counts of what it answers.',
  access_rules_covered: `${ADMIN}what a rule hides, and gets a count per rule.`,
  access_undecided: `${ADMIN}what waits, and gets two counts.`,
  agents_stuck: `${ADMIN}whose person an agent is, and gets a count per agent.`,
  agents_unseen: `${ADMIN}whose person an agent is, and gets names of agents.`,
  // Messages between agents.
  agent_messages_older:
    'The app cannot call it: for agent_older_wait alone, which answers yes or no for the whole workspace, the same to everybody, and nothing about a message.',
  // A workspace admin's numbers.
  folder_map_stats:
    'Raises for anyone but a workspace admin (lifecycle_check_admin), and answers counts of routes by folder.',
  loop_status_counts:
    "Raises for anyone but a workspace admin, and answers four counts of the loop's work.",
  loop_unlock:
    'Raises for anyone but a workspace admin, and answers how many memories it opened to the loop again.',
  // The decision on one memory: only who holds its keys, or decides for the person it came from.
  access_decidable:
    'Shows a state only to who decides for the person the memory came from (access_decides_for()), and that through memory_access_shown.',
  memory_access_shown: 'Answers only where may_overrule_access() does, which tests the keys.',
  memory_copies:
    'The app cannot call it, and it answers only where may_overrule_access() does, which tests the keys.',
  memory_copies_wait:
    'Acts only on what memory_copies names, behind may_overrule_access(), and answers ids to the one who overruled.',
  usage_shown_today:
    'Answers which of the ids it is given the caller was shown today, from the rows of the caller alone.',
  memory_access_person:
    'The app cannot call it: it answers the person a memory came from, which its callers use only to choose whom to answer.',
  memory_access_widened: 'The app cannot call it: an update that answers nothing.',
  // Not the status of every member, as this said until a check ran it as one (DEV-33138): the time is
  // when another person's waiting memory was saved (403-access-check-admin.sql).
  access_check_down_since: `${ADMIN}what waits, and gets one time: since when the oldest save waits for its check.`,
  // ANALYZE's statistics of a whole table: sampled numbers that no one memory moves, and they choose
  // how a search reads, not what it answers.
  // "Not what it answers" held only once both ways counted alike: the small workspace's own count ran
  // past the index's bound, 62 where that said 51, and a memory at the bar went (DEV-33138).
  stems_common:
    'Names which of the stems asked are among the 1,000 most common of the whole table, each in 1 chunk of 400 or more: it chooses between ways to read the words, which count each stem as the caller and no further than one past the same bound (stems_over, or stems_held with stems_surely_common before it until the indexes of stems_over are there, and ownWords in query.ts), so neither the number nor the answer turns on it (recall-reader-only.test.ts).',
  chunks_telling:
    'Puts the ids chunks_matching has just given it, which tests the keys, in the order of their rank, in the same snapshot: it reads no other chunk and answers no other id.',
  telling_query:
    "The app cannot call it: it chooses the words chunks_matching is asked for by the whole table's statistics, as 400-search-telling-words.sql states and accepts, and chunks_matching tests the keys.",
  chunks_kept_more:
    'The app cannot call it, and it is no definer: it reads as the owner only where chunks_kept runs it, which gives it the nodes the caller may read, and it answers a yes or no, whether those hold more memories than a bound, from memory_counts alone, which counts only memories with no access keys (372-memory-counts-open.sql).',
  workspace_memories_estimate:
    "One sampled estimate of the workspace's size, the same for each of its members: it chooses a plan.",
  workspace_vectors_estimate:
    "One sampled estimate of the workspace's size, the same for each of its members: it chooses a plan.",
  // Files: no memory is read.
  file_why: 'Reads the uses of one file (item_usage), for who may read the file: no memory.',
  record_file_read: 'Inserts one use of a file the caller may read, and reads nothing.',
  // The loop's changes to files. 373-access-definers.sql leaves these as they are: a member's accept
  // gives them a change that member already read through improvements_app.
  restricted_evidence:
    "Judges the places of the memories one change of the loop's cites and answers ids the change itself holds (373 leaves it as it is).",
  settle_improvement:
    'Only who decided a change settles it: it marks the memories the change cites and answers how many (373 leaves it as it is).',
  dismiss_private_improvement:
    'Only the owner of a private proposal: it marks the targets its citations name and answers a count of rows.',
  reopen_restored_fixes:
    "Only who restored the file's version: it reopens fix rows of that file and answers nothing.",
  restored_fix_rows:
    'The app cannot call it: ids of memory_targets rows, for the update in reopen_restored_fixes alone.',
  memory_off_files:
    'The app cannot call it: a yes or no for restored_fix_rows and restore_reopens_fixes about a memory a change of that file cites. The second answers restoreFile, once it knows the caller may write that file, whether one of them may no longer stand there, never which.',
  // Writes that answer nothing of a memory.
  memory_route_restore:
    "An update that answers nothing: it moves one route of the folder map to the memory named, when that one is live in the route's folder.",
  // The counts hold memories the caller may not read: 1 of them where the caller read 0 (DEV-33138).
  // They stay whole, because the audit event is the record of what a delete took.
  delete_source:
    "A delete by who may write the source's place: it takes every memory that holds only that source's text, whoever may read it, and answers two counts of all that went, hidden ones too, for the audit event alone, which says what a delete took and which only a workspace admin reads; no route hands them to the caller (sources/delete.ts answers nothing, delete-batch.ts counts again what the caller could read).",
  delete_workspace_rows:
    'The app cannot call it: the delete of a whole workspace, behind the admin test of delete_workspace.',
  // Messages between agents. No memory is read: they have keys of their own, which agent_may_read
  // (421-agent-talks.sql) tests, so the test does not stand in these bodies.
  agent_talk_known_jobs:
    'Counts only messages that agent_may_read lets the caller read, with the keys of readable_access_keys(), and answers ids of their jobs.',
  agent_talk_was_open:
    'Raises for a caller that names anybody but the person it counts as, and the worker, which has no principal, names whom it writes for: it asks agent_may_read about every message of one talk, with the keys that person holds, and answers a yes or no, whether a summary may be told to them.',
  agent_word_open:
    'The app cannot call it: agent_words_matching gives it the keys of readable_access_keys(), and it tests the message or the talk of a hit with them.',
  agent_words_way:
    "The app cannot call it: it chooses by the planner's estimates how agent_words_matching reads the words, which tests each hit whichever way it is.",
  place_agent_message:
    'Raises for anyone whose agent is not one of the two sessions, and answers ids: the talk, the job and the audience their message goes to.',
  write_agent_message_words:
    "Raises for anyone but one of the message's two people: it writes the words they give it, and answers nothing.",
  count_agent_message:
    "Raises for anyone but one of the message's two people: it counts that message in its talk and jobs, and answers nothing.",
  write_agent_notice:
    "Inserts one notice between two sessions that changed one file, one of them the caller's, and answers nothing.",
  // DEV-37813: write_agent_ended only hands on to this one now, and agent_ended_asked tests the keys.
  write_agent_ended_notices:
    'Inserts notices to who asked an agent of the caller that ended and still sees that agent, one for each question and none twice, each in the talk and for the audience that place_agent_message gives it, and answers the ids of those it wrote, which the caller made.',
  settle_agent_questions:
    "Marks open questions of the caller's own sessions that ended as answered, for a person alone, and answers how many: the caller wrote them.",
  reopen_agent_questions:
    'Raises for anyone but the key and the person of the session named, and while that one has ended: it marks questions of that session and its sub-agents that were settled with no message as open again, and answers how many: the caller wrote them.',
  // The name of the table is also that of the workspace's switch for these messages.
  set_agent_messages:
    'Raises for anyone but a workspace admin (lifecycle_check_admin), and sets the switch workspaces.agent_messages: it reads no message.',
  sign_in_agent_key: 'Reads the switch workspaces.agent_messages for one key: no message.',
  sign_in_member: 'Reads the switch workspaces.agent_messages for one member: no message.',
  set_agent_address:
    "Raises for anyone but the agent's owner or a workspace admin (agent_key_right), and while the switch workspaces.agent_messages is off: it names an agent's address and the session behind it, and reads no message.",
  set_agent_webhook:
    'Raises for anyone who may not name the address (agent_address_right), and while the switch workspaces.agent_messages is off: it writes the webhook of a fixed address, and reads no message.',
  // A pool of agents (438-agent-pools.sql). None of them reads a text: ids, states and times.
  agent_pool_pick:
    "Answers one member of a pool, and only one whose session the sending session may write to (agent_may_write): of messages it reads which member holds that session's own newest open question to the pool, an id, to send a follow-up there.",
  agent_pool_assign:
    "Raises for anyone but the person who sent the question, and unless it went to a member of the pool: it notes the id of the caller's own question as that pool's, and reads its kind and its two sessions alone.",
  agent_pool_park:
    'The app cannot call it: it marks a question of a pool as one that moves on, by its id, and reads only that it is not handed out and has no answer.',
  agent_pool_free:
    'The app cannot call it: with a pool that goes it gives the questions that waited in it back to the address each was written to, by their ids, and reads only that they are not handed out, have no answer and still have a text.',
  set_agent_pool_member:
    "Raises for anyone who may not name the member's address (agent_address_right) or change the pool (agent_pool_right), and while the switch workspaces.agent_messages is off: it writes who is in a pool, and of messages only parks, by their ids, what waits with a member it pauses (agent_pool_park).",
};

/**
 * The readers that test the keys for the other side: what the caller may NOT read. The pattern above
 * takes that for the test, and it is the opposite: each says what becomes of what it finds there.
 */
const NAMES_HIDDEN: Record<string, string> = {
  overrule_memory_access:
    'Answers nothing: where a live memory the caller may not read holds the same words in the same place, it gives the overruled one a dedupe key of its own, so that no conflict tells of the other.',
  memories_hidden:
    "Only the app role may run it, and one statement does: an agent's restore (memories/restore.ts) leaves those ids out of what it judges, so that what a rule hides reads as what was never there; the ids stay inside that statement, and no route hands one on.",
};

interface Reader {
  name: string;
  tables: string[];
  keys: boolean;
  hidden: boolean;
}

it('finds the functions it is about: the search, the counts of recall and the filter of a search', async () => {
  const found = new Map(readers.map((reader) => [reader.name, reader]));
  // Not one of them missing, and each with its test: a query that finds nothing would pass the rest.
  for (const name of [
    'chunks_matching',
    'stems_counted',
    'stems_over',
    'stems_surely_common',
    'chunks_kept',
    'file_cited_memories',
  ]) {
    expect(found.get(name), name).toMatchObject({ keys: true });
  }
  expect(found.get('chunks_matching')?.tables).toEqual(['chunks', 'memories']);
  // Its line in EXEMPT goes by its name, and is true of these counts alone: not of a memory's own rows.
  expect(found.get('chunks_kept_more')?.tables).toEqual(['memory_counts']);
  expect(found.size).toBeGreaterThanOrEqual(49);
});

it('every definer function the app may run that reads memories tests access keys, or says why it need not', async () => {
  const open = readers
    .filter((reader) => !reader.keys && !(reader.name in EXEMPT))
    .map((reader) => `${reader.name} reads ${reader.tables.join(', ')}`);
  expect(open).toEqual([]);
});

it('a function that answers what the caller may not read says what becomes of that answer', () => {
  const hiding = readers.filter((reader) => reader.hidden).map((reader) => reader.name);
  expect(hiding).toContain('memories_hidden');
  expect(hiding.filter((name) => !(name in NAMES_HIDDEN))).toEqual([]);
  expect(Object.keys(NAMES_HIDDEN).filter((name) => !hiding.includes(name))).toEqual([]);
  for (const why of Object.values(NAMES_HIDDEN)) expect(why).toMatch(/^[A-Z].*\.$/);
});

// For an id it is asked, memories_hidden tells a hidden memory from a missing one, which no read by
// the id does. So it matters where it is asked: one place, which hands none of its ids on.
it('memories_hidden is asked for by the restore alone, in a statement that leaves its ids out', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const uses: string[] = [];
  for (const top of ['packages', 'apps']) {
    for (const part of readdirSync(join(root, top))) {
      const src = join(root, top, part, 'src');
      if (!existsSync(src)) continue;
      for (const name of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        if (!/\.tsx?$/.test(name)) continue;
        const text = readFileSync(join(src, name), 'utf8');
        for (const line of text.split('\n')) {
          if (line.includes('memories_hidden'))
            uses.push(`${top}/${part}/src/${name}: ${line.trim()}`);
        }
      }
    }
  }
  expect(uses).toEqual([
    'packages/domain/src/memories/restore.ts: and c.id not in (select memories_hidden(array(select id from chain)))`);',
  ]);
});

// DEV-33138: three of the reasons said what a check then showed to be untrue. Each names now what
// holds it, and the test of that is where the sentence says.
it('gives no reason that a check proved wrong', () => {
  expect(EXEMPT.access_check_down_since).toMatch(/^Answers only to an admin /);
  expect(EXEMPT.access_check_down_since).not.toMatch(/every member/);
  expect(EXEMPT.stems_common).not.toMatch(/not what it answers/);
  expect(EXEMPT.stems_common).toMatch(/no further than one past the same bound/);
  expect(EXEMPT.delete_source).toMatch(/hidden ones too, for the audit event alone/);
});

it('keeps no reason for a function that is gone or tests the keys now', async () => {
  const untested = new Set(readers.filter((reader) => !reader.keys).map((reader) => reader.name));
  expect(Object.keys(EXEMPT).filter((name) => !untested.has(name))).toEqual([]);
  for (const why of Object.values(EXEMPT)) expect(why).toMatch(/^[A-Z].*\.$/);
});
