import { randomUUID } from 'node:crypto';
import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { withFieldEncrypter } from '../crypto/fields.ts';
import { busyError, pgErrorCode } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { countingMessages, placeMessages, TEXT_COLUMN, writingWordsOf } from './talks.ts';
import { endedText } from './words.ts';

/** Nobody saw session `s`, which runs in session `r`, for as long as one of its client stays away. */
const unseen = (s: SQL, r: SQL): SQL =>
  sql`greatest(${s}.seen_at, ${r}.seen_at) < now() - case when ${r}.harness = 'other'
        then interval '1 day' else interval '11 minutes' end`;

/**
 * Whether session `s` in run `r` has ended. A fixed address's ends only when said to. agent_ended_at in
 * 428-agent-summaries.sql says the same with the time.
 */
export const hasEnded = (s: SQL, r: SQL): SQL =>
  sql`(${s}.state = 'ended' or ${r}.state = 'ended' or (not ${r}.fixed and ${unseen(s, r)}))`;

/**
 * hasEnded as the board shows it: a fixed address silent for a day is done like a client without hooks,
 * though messages still reach it.
 */
export const looksEnded = (s: SQL, r: SQL): SQL =>
  sql`(${s}.state = 'ended' or ${r}.state = 'ended' or ${unseen(s, r)})`;

/** Whether session `a` sees session `b`, as agent_sessions_app and agent_own say for a key of `a`. */
const sees = (a: SQL, b: SQL): SQL =>
  sql`(not (${b}.private or ${b}.limited)
       or coalesce(agent_own(${b}.person_id, ${b}.principal_id, ${a}.person_id, agent_session_reader(${a}.id)), false)
       or agent_address_hears(${b}.id, ${a}.principal_id))`;
/**
 * Whether `a` may write to `b`, as sendMessage has it: it sees `b`, and a private or folder-key `a` writes to
 * its own person's agents only. `ar`: a's run.
 */
const mayWrite = (a: SQL, ar: SQL, b: SQL): SQL =>
  sql`(${sees(a, b)}
       and (not (${a}.private or ${a}.limited or ${ar}.private or ${ar}.limited)
            or coalesce(agent_own(${a}.person_id, ${a}.principal_id, ${b}.person_id, agent_session_reader(${b}.id)), false)
            or agent_address_hears(${a}.id, ${b}.principal_id)))`;

/** An open question to an agent that ended (`sub`: a sub-agent, or a whole session), and who waits for its answer. */
type Asked = {
  id: string;
  subId: string;
  subJob: string;
  sub: string;
  askerId: string;
  askerJob: string;
  /**
   * Who can still be asked: the orchestrator of the ended one, unless it asked, has ended too or the asker
   * may not write to it.
   */
  orchestrator: string | null;
};

/**
 * The notices' write refuses (OB403) when something changed between the two statements of one end: an asker
 * turned private or a question was answered. The end is undone and reported as 40001, so it is sent again and
 * places anew.
 */
const MOVED = { code: '40001' };

/**
 * Tells everybody waiting for an answer of an agent that it ended: `ended` alone, or a session with all its
 * sub-agents. Once per question, also when `ended` is put again. Questions stay open: the run may answer them
 * (openQuestion), a resumed session its own, or a person. Nobody is told here of a session that only went
 * quiet. Last in putSession's transaction.
 *
 * Only who still sees the agent is told, and the orchestrator is named only to an asker that may write to it.
 * A session that turns private with its end call is its person's own from then on.
 *
 * Which questions nobody was told of the database says (agent_ended_asked, 430-agent-ended.sql), where no row
 * policy hides a notice from a team agent. The write skips one already told and only what it wrote is worded
 * and counted. A fixed number of statements, however many asked.
 */
export async function tellAskers(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  ended: { id: string; isSession: boolean },
): Promise<void> {
  const { workspaceId } = caller;
  const asked = await tx.execute<Asked>(sql`
    select q.id, s.id as "subId", coalesce(s.job_id, s.root_id) as "subJob", s.address as sub,
           f.id as "askerId", coalesce(f.job_id, f.root_id) as "askerJob",
           case when p.id <> f.id and not ${hasEnded(sql`p`, sql`pr`)}
                     and ${mayWrite(sql`f`, sql`fr`, sql`p`)} then p.address end as orchestrator
      from agent_messages q
      join agent_sessions s on s.id = q.to_id
      join agent_sessions f on f.id = q.from_id
      join agent_sessions fr on fr.id = f.root_id
      left join agent_sessions p on p.id = s.parent_id
      left join agent_sessions pr on pr.id = p.root_id
     where q.id = any (array(
             select agent_ended_asked(${ended.id}::uuid, ${ended.isSession ? sql`true` : sql`false`})))
       and not ${hasEnded(sql`f`, sql`fr`)} and ${sees(sql`f`, sql`s`)}
     order by q.created_at, q.id`);
  if (asked.length === 0) return;

  const letters = await withFieldEncrypter(tx, ctx, workspaceId, (encrypt) =>
    asked.map((question) => {
      const id = randomUUID();
      const text = endedText(question.sub, question.orchestrator);
      return { id, question, text, sealed: Buffer.from(encrypt(TEXT_COLUMN, id, text)) };
    }),
  );
  const placed = await placeMessages(
    tx,
    ctx,
    workspaceId,
    letters.map(({ question, text }) => ({
      from: { id: question.subId, jobId: question.subJob },
      to: { id: question.askerId, jobId: question.askerJob },
      kind: 'notice' as const,
      questionId: question.id,
      text,
    })),
  );
  const list = (ids: (string | null | undefined)[]) =>
    `{${ids.map((id) => id ?? 'NULL').join(',')}}`;
  const written = new Set(
    (
      await tx
        .execute<{ id: string }>(sql`
        select write_agent_ended_notices(
                 ${list(letters.map(({ id }) => id))}::uuid[],
                 ${list(letters.map(({ question }) => question.id))}::uuid[],
                 ${`{${letters.map(({ sealed }) => `"\\\\x${sealed.toString('hex')}"`).join(',')}}`}::bytea[],
                 ${list(placed.map((place) => place?.talkId))}::uuid[],
                 ${list(placed.map((place) => place?.jobId))}::uuid[],
                 ${list(placed.map((place) => place?.audienceId))}::uuid[]) as id`)
        .catch((error: unknown) => {
          throw (pgErrorCode(error) === 'OB403' ? busyError(MOVED) : null) ?? error;
        })
    ).map(({ id }) => id),
  );
  const notices = letters.filter(({ id }) => written.has(id));
  if (notices.length === 0) return;
  // In this order, as sendMessage does: who waits for the log's lock then holds no talk and no job.
  await Promise.all([
    tx.execute(writingWordsOf(notices)),
    recordAudit(tx, caller, {
      action: 'message.send',
      resourceKind: 'agent_message',
      resourceId: notices[0]?.id ?? null,
      detail: {
        kind: 'notice',
        fromId: ended.id,
        toIds: [...new Set(notices.map(({ question }) => question.askerId))],
      },
    }),
    tx.execute(countingMessages(notices.map(({ id }) => id))),
  ]);
}
