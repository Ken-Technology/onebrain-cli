import { type SQL, sql } from 'drizzle-orm';
import { wasFixed } from './sessions.ts';

// What a folder key may hear at a closed fixed address's session. THE ONE PLACE that says it: the waiting
// mail, arrival marks, the log and openQuestion ask here, and nothing else shows such a key a message (the
// board refuses it; export is a person's). apps/api/test/mcp/fixed-address-folder-key.test.ts asks every
// reader.
//
// While the address is open a folder key is not the address at all (folderKeyHas). A closed one is its folder
// keys', but may hold what was written while open, so each message decides, not the `limited` mark. Every
// session that is or was a fixed address (wasFixed) is covered, also after the flag is cleared.

/**
 * The session at the other end is one of the own agents of session `o` (agent_own, sql/420-agent-messages.sql),
 * or of a team agent that the address of `o` names (agent_address_hears there).
 */
const ownAgent = (o: SQL, other: SQL): SQL => sql`
  exists (select 1 from agent_sessions x
           where x.id = ${other}
             and (agent_own(${o}.person_id, ${o}.principal_id, x.person_id, agent_session_reader(x.id))
                  or agent_address_hears(${o}.id, x.principal_id)))`;

/**
 * A notice names sessions in its text, so a folder key hears it only when every named session still exists
 * and is one of its owner's agents:
 *
 * - a notice about a question or message (reply_to): the other end of it, and about_id where set;
 *
 * - a file notice: the session it is stored with, which speaks for all it names (`tell` in overlap.ts writes
 * one for each side). agent_overlaps is not asked, as it is purged after a day and the notice stays 30.
 */
const ownNotice = (m: SQL, o: SQL): SQL => sql`
  (case when ${m}.reply_to is null
        then ${m}.about_id is not null and ${ownAgent(o, sql`${m}.about_id`)}
        else (${m}.about_id is null or ${ownAgent(o, sql`${m}.about_id`)})
             and exists (select 1 from agent_messages q
                          where q.id = ${m}.reply_to
                            and ${ownAgent(o, sql`case when q.from_id = ${o}.id then q.to_id else q.from_id end`)})
   end)`;

/**
 * A condition on message `m` and session `o` it was written to, or with `sent` from: true for a session that
 * never was a fixed address's. At one that is or was, a folder key hears what its owner's agents wrote to it,
 * its person's words, One Brain's notices that name nobody else (ownNotice), and what it wrote to those
 * agents. The team agents the address names count with them, in what was written before the naming too.
 * Teammates', other team agents' and wide keys'
 * replies to them are not its.
 */
export const heardBy = (m: SQL, o: SQL, side: 'got' | 'sent' = 'got'): SQL =>
  side === 'sent'
    ? sql`(not ${wasFixed(o)} or ${ownAgent(o, sql`${m}.to_id`)})`
    : sql`(not ${wasFixed(o)}
           or case when ${m}.kind = 'notice' then ${ownNotice(m, o)}
                   else (${m}.from_id is null and ${m}.from_person_id = ${o}.person_id)
                        or ${ownAgent(o, sql`${m}.from_id`)} end)`;
