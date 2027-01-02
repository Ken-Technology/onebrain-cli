import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { holdRules } from '../access-rules/lock.ts';
import { decryptField, encryptField } from '../crypto/fields.ts';
import { pgErrorCode } from '../errors.ts';
import type { WorkerDeps } from '../types.ts';
import { countMessage, placeMessage, TEXT_COLUMN } from './talks.ts';
import { live, writeNotice } from './wake-notice.ts';
import { claimText, clashText, movedText, nudgeText, standInText, unheardText } from './words.ts';

// AMEM-171: a talk is between agents and never needs a person. What nobody answers is brought to an agent.

type Overdue = {
  step: 'nudge' | 'move';
  ref: string;
  text: Buffer;
  byTerminal: boolean;
  talk: string;
  askerId: string;
  asker: string;
  askerPerson: string;
  askerJob: string;
  askedId: string;
  asked: string;
  askedPerson: string;
  askedJob: string;
};

/**
 * Every minute, each unanswered question with something due (agent_overdue): the asked agent is called again,
 * 30 minutes later the question goes to another on the same work, and with none the asker hears no answer
 * comes. One transaction each. Answers how many it did.
 */
export async function tellOverdue(deps: WorkerDeps, workspaceId: string): Promise<number> {
  const due = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<{ id: string }>(sql`select id from agent_overdue(app_workspace_id(), 200)`),
  );
  let done = 0;
  for (const { id } of due) {
    try {
      const told = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
        tellOne(tx, deps, workspaceId, id),
      );
      if (told) done += 1;
    } catch (error) {
      log.error('Could not look after a question without an answer', {
        workspaceId,
        messageId: id,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return done;
}

async function tellOne(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  // First, as in moveOne (pool-move.ts): the rules stay as they are read.
  await holdRules(tx, workspaceId);
  // With the lock an answer that is being written comes first, and a second worker leaves the question alone.
  const locked = await tx.execute(sql`
    select 1 from agent_messages m
     where m.workspace_id = app_workspace_id() and m.id = ${id} and m.answered_at is null
       for no key update skip locked`);
  if (locked.length === 0) return false;
  const [question] = await tx.execute<Overdue>(sql`
    select u.step, m.ref, m.text_enc as text, m.by_terminal as "byTerminal", m.talk_id as talk,
           a.id as "askerId", a.address as asker, a.person_id as "askerPerson",
           coalesce(a.job_id, a.root_id) as "askerJob",
           s.id as "askedId", s.address as asked, s.person_id as "askedPerson",
           coalesce(s.job_id, s.root_id) as "askedJob"
      from agent_overdue(app_workspace_id(), 200) u join agent_messages m on m.id = u.id
           join agent_sessions a on a.id = m.from_id join agent_sessions s on s.id = m.to_id
     where u.id = ${id}`);
  if (!question) return false;
  const { ref, asker, asked } = question;
  const toAsker = {
    id: question.askerId,
    personId: question.askerPerson,
    jobId: question.askerJob,
  };
  if (question.step === 'nudge') {
    const to = { id: question.askedId, personId: question.askedPerson, jobId: question.askedJob };
    await writeNotice(tx, deps, workspaceId, to, nudgeText(asker, ref), id);
    return true;
  }
  // Its words are not written anew while an erasure takes words away: the minute after it looks again.
  const [open] = await tx.execute(sql`
    select 1 from erasures where workspace_id = app_workspace_id() and state in ('queued', 'running') limit 1`);
  if (open) return false;
  const [other] = await tx.execute<{ id: string; address: string; job: string }>(
    sql`select id, address, job_id as job from agent_stands_in(${id}::uuid)`,
  );
  const text =
    other &&
    (await decryptField(tx, deps, workspaceId, TEXT_COLUMN, id, question.text).catch(() => null));
  if (!other || !text) {
    await writeNotice(tx, deps, workspaceId, toAsker, unheardText(asked), id);
    return true;
  }
  const to = { id: other.id, personId: question.askerPerson, jobId: other.job };
  await writeNotice(tx, deps, workspaceId, to, standInText(asker, asked, ref), null);
  await writeNotice(tx, deps, workspaceId, toAsker, movedText(asked, other.address, ref), null);
  await askInstead(tx, deps, workspaceId, id, { ...question, text }, to);
  return true;
}

/**
 * The question goes on, as a pool's does (moveOne): a new one with the same name, so the asker gets its
 * answer; the first counts as answered and keeps its words.
 */
async function askInstead(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  id: string,
  question: Omit<Overdue, 'text'> & { text: string },
  to: { id: string; personId: string; jobId: string },
): Promise<void> {
  const { askerId, askerPerson, askerJob, ref, talk, byTerminal, text } = question;
  const copy = randomUUID();
  const sealed = await encryptField(tx, deps, workspaceId, TEXT_COLUMN, copy, text);
  const placed = await placeMessage(tx, deps, workspaceId, {
    from: { id: askerId, jobId: askerJob },
    to: { id: to.id, jobId: to.jobId },
    kind: 'question',
    questionId: null,
    text,
  });
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, ref,
                                text_enc, ready_at, by_terminal, talk_id, job_id, audience_id, access_keys)
    values (${copy}, ${workspaceId}, 'question', 'ready', ${askerId}, ${askerPerson}, ${to.id}, ${to.personId}, ${ref},
            ${Buffer.from(sealed)}, now(), ${byTerminal}, ${placed.talkId}, ${placed.jobId}, ${placed.audienceId},
            case when exists (select 1 from access_rules r
                               where r.workspace_id = app_workspace_id() and r.state = 'active')
                 then array[${askerPerson}::uuid] end)`);
  await tx.execute(sql`update agent_messages set answered_at = now() where id = ${id}`);
  await tx.execute(sql`
    update agent_talks k set unsummarized = greatest(k.unsummarized, 1), asked_at = (
      select min(q.created_at) from agent_messages q
       where q.talk_id = k.id and q.kind = 'question' and q.answered_at is null and q.text_enc is not null
         and q.state in ('ready', 'delivered') and q.created_at > coalesce(k.decided_at, '-infinity'))
     where k.workspace_id = app_workspace_id() and k.id = ${talk}`);
  // Last, as in a send: it locks the talk.
  await countMessage(tx, copy, text);
}

/**
 * Those who went on with different answers hear so, once per talk: whoever wrote or got one of `messages` and
 * still runs. As a reply it wakes an idle agent.
 */
export async function tellClash(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  talkId: string,
  messages: string[],
): Promise<void> {
  if (messages.length === 0) return;
  const sides = await tx.execute<{
    id: string;
    personId: string;
    jobId: string;
    message: string;
    others: string[];
  }>(sql`
    select s.id, s.person_id as "personId", coalesce(s.job_id, s.root_id) as "jobId",
           (array_agg(m.id order by m.created_at desc))[1] as message,
           array_agg(distinct o.address) as others
      from agent_messages m
           cross join lateral (values (m.from_id, m.to_id), (m.to_id, m.from_id)) side (own, other)
           join agent_sessions s on s.id = side.own join agent_sessions r on r.id = s.root_id
           join agent_sessions o on o.id = side.other
     where m.workspace_id = app_workspace_id() and m.talk_id = ${talkId}
       and m.id = any(${`{${messages.join(',')}}`}::uuid[]) and ${live(sql`s`, sql`r`)}
       and not exists (
         select 1 from agent_messages n join agent_messages q on q.id = n.reply_to
          where n.to_id = s.id and n.kind = 'notice' and n.about_id is null
            and q.talk_id = m.talk_id and q.kind <> 'question')
     group by s.id order by s.id`);
  for (const { message, others, ...to } of sides) {
    await writeNotice(tx, deps, workspaceId, to, clashText(others), message);
  }
}

/**
 * Whoever got one of `messages`, in which an agent claims a person approved, is told to look for the person's
 * own words and what to hold without them. Once per message, only one the talk's sentence did not know
 * (`since`), none older than an hour. A reply to nothing, so it wakes nobody.
 */
export async function tellClaim(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  messages: string[],
  since: string | null,
): Promise<void> {
  if (messages.length === 0) return;
  const told = await tx.execute<{ id: string; personId: string; jobId: string; from: string }>(sql`
    select distinct s.id, s.person_id as "personId", coalesce(s.job_id, s.root_id) as "jobId", f.address as "from"
      from agent_messages m join agent_sessions f on f.id = m.from_id
           join agent_sessions s on s.id = m.to_id join agent_sessions r on r.id = s.root_id
     where m.workspace_id = app_workspace_id() and m.id = any(${`{${messages.join(',')}}`}::uuid[])
       and m.state in ('ready', 'delivered') and ${live(sql`s`, sql`r`)}
       and coalesce(m.ready_at, m.created_at) > greatest(coalesce(${since}::timestamptz, '-infinity'), now() - interval '1 hour')
     order by s.id, f.address`);
  for (const { from, ...to } of told) {
    await writeNotice(tx, deps, workspaceId, to, claimText(from), null);
  }
}
