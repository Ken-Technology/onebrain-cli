import { randomUUID } from 'node:crypto';
import { type Caller, literal, type Tx, together, withPrincipalReading } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { accessRulesActive } from '../access-rules/active.ts';
import { requireScope } from '../agents/scopes.ts';
import { auditOf } from '../audit/record.ts';
import { withKeyRow } from '../crypto/fields.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode, pgRefusal } from '../errors.ts';
import { maskSecrets } from '../redaction/index.ts';
import type { Ctx } from '../types.ts';
import { isFixedAddress, newAddress, noAgent } from './address.ts';
import { queueMessageCheck } from './allowed.ts';
import { heardBy } from './heard.ts';
import { poolMember } from './pool.ts';
import {
  isOwn,
  isOwnAgent,
  notOwn,
  ownSession,
  type SessionRow,
  sessionAt,
  sessionsAt,
} from './sessions.ts';
import { requireMessages } from './settings.ts';
import { toSubAgents } from './sub-agents.ts';
import { countingMessage, placeOf, TEXT_COLUMN, writingWords } from './talks.ts';
import type { MessageKind, SendInput, SentMessage } from './types.ts';

export { TEXT_COLUMN };

/**
 * POST agent-messages: one message for each agent it goes to, with the scope a save needs. The receiver's
 * line hears of it at commit (420-agent-messages.sql). With an active access rule one to a teammate's agent
 * waits as `checking` for the worker (checkMessage) and nothing of it shows on the board until then.
 *
 * `to` can name a pool (pool.ts): the message is written to the member agent_pool_pick names, and every check
 * runs against that member. Only a name no session has is looked up as a pool.
 */
export async function sendMessage(
  ctx: Ctx,
  caller: Caller,
  input: SendInput,
): Promise<SentMessage[]> {
  requireScope(caller, 'remember');
  await requireMessages(ctx, caller);
  if (!('replyTo' in input) && input.to === 'sub-agents')
    return toSubAgents(ctx, caller, input, sendMessage);
  const { workspaceId } = caller;
  // onebrain mcp did it before the text left the machine. A client without it, and a plain call of
  // the API, did not. A text that is masked stays as it is.
  const { text } = maskSecrets(input.text);
  // Any session of the caller's key may be named, and what a session wrote is read by whoever may read it. So
  // what only its own person reads goes out as a session of that kind, or the whole workspace would read it.
  // Asked first: a refused sender hears nothing of a receiver or question.
  const asItsOwn = (from: SessionRow) => {
    if ((caller.pathPrefix !== null || input.private === true) && !from.ownOnly) {
      throw new DomainError(
        'forbidden',
        'A key for one folder, and a command in a private folder, write as a session of that folder only',
      );
    }
  };
  const read = (tx: Tx) =>
    together([
      'replyTo' in input
        ? whoAsked(tx, caller, input.from, input.replyTo, asItsOwn)
        : fromAndTo(tx, caller, input.from, input.to, asItsOwn, input.needsReply === true),
      withKeyRow(tx, ctx, workspaceId),
    ]);
  const sent = await withPrincipalReading(ctx.db, caller, read, async (tx, [sides, keys], last) => {
    const { from, to, question, pool } = sides;
    if (!to) throw noAgent();
    // Only after the question was found: one the sender may not know gets the words it got before.
    if (question && 'replyTo' in input && input.to !== undefined && !namesAsker(input.to, from, to))
      throw new DomainError('invalid_request', otherThanAsker(input.replyTo, to.address));
    const teammate = to.personId !== from.personId;
    // The person's own agents as the policy of agent_sessions has them (agent_own in 420-agent-messages.sql):
    // a team agent working for the person is none of them, unless the fixed address names it (isOwnAgent).
    if ((from.ownOnly || caller.pathPrefix !== null) && !(await isOwnAgent(tx, from, to))) {
      throw new DomainError(
        'forbidden',
        'An agent in a private folder, or with a key for one folder, only messages agents of the same person',
      );
    }
    const kind: MessageKind = question
      ? 'answer'
      : 'needsReply' in input && input.needsReply
        ? 'question'
        : 'note';
    // A team agent reads with its own keys, not its person's: one to it is checked as one to a
    // teammate is, whoever but itself sends it. The database says the same (agent_messages_access).
    const checked = teammate || (to.readerId !== to.personId && to.readerId !== from.readerId);
    const waits = checked && (await accessRulesActive(tx));
    // An answer to an ended agent is kept: it settles the question, which else stands on a person's list for
    // good. Only one the access rules must check first is not, as that check delivers to an agent that is
    // there.
    let left: string | undefined;
    if (to.ended) {
      if (!question || waits) throw await endedError(tx, caller, from, to, question !== null);
      left = await answeredTheGone(tx, caller, from, to);
    }
    if (question) await (waits ? holds : answered)(tx, question.id);
    const id = randomUUID();
    const sealed = await encryptField(tx, keys, workspaceId, TEXT_COLUMN, id, text);
    const placing = { from, to, kind, questionId: question?.id ?? null, text };
    const place = waits ? null : await placeOf(tx, keys, workspaceId, placing);
    const inserting = (ref: string | null) => sql`
        insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, ref, reply_to, text_enc, ready_at, by_terminal,
                                    talk_id, job_id, audience_id)
        select ${literal(id)}::uuid, app_workspace_id(), ${literal(kind)},
               ${literal(waits ? 'checking' : 'ready')}, ${literal(from.id)}::uuid,
               ${literal(from.personId)}::uuid, ${literal(to.id)}::uuid, ${literal(to.personId)}::uuid,
               ${orNull(ref)}::text, ${orNull(question?.id)}::uuid,
               ${literal(Buffer.from(sealed))}::bytea, ${waits ? null : sql`now()`}::timestamptz,
               ${input.byTerminal ? sql`true` : sql`false`}, p.talk_id, p.job_id, p.audience_id
          from ${place ?? NOWHERE} p
        on conflict (workspace_id, to_id, ref) do nothing returning state`;
    // The database has the last word (sql/425-agent-message-access.sql): a rule was switched on since
    // the question above. The message has its place in a talk by now, so nothing of it may stay.
    const rulesChanged = () =>
      new DomainError('conflict', 'The access rules just changed. Send it again');
    // Alone, where what the rest does depends on it: the rules can hold it back, and a question's name
    // is unique for its receiver, so taken, the insert writes nothing.
    const alone = checked || kind === 'question';
    let ref: string | null = null;
    if (alone) {
      let made: { state: string } | undefined;
      do {
        ref = kind === 'question' ? newAddress() : null;
        [made] = await tx.execute<{ state: string }>(inserting(ref));
      } while (!made);
      if (place && made.state === 'checking') throw rulesChanged();
      // A question of a pool is a task of the member it went to, and is parked right away when that
      // one cannot take it now: then no member can, and the worker tells who asked (pool-move.ts).
      if (pool && kind === 'question') {
        await tx.execute(
          sql`select agent_pool_assign(${literal(id)}::uuid, ${literal(pool.id)}::uuid)`,
        );
      }
    }
    // Sent together with the commit and run in this order. The count needs the row and comes after the event,
    // so whoever waits for the workspace's log lock holds no talk and no job.
    await last([
      ...(alone ? [] : [inserting(null)]),
      ...(place ? [writingWords(id, text)] : []),
      auditOf(caller, {
        action: 'message.send',
        resourceKind: 'agent_message',
        resourceId: id,
        detail: { kind, fromId: from.id, toId: to.id, ...(pool ? { poolId: pool.id } : {}) },
      }),
      ...(place ? [countingMessage(id)] : []),
    ]).catch((error: unknown) => {
      // A message the database holds back gets no words (sql/421-agent-talks.sql): that undid all.
      throw !alone && pgErrorCode(error) === 'OB403' ? rulesChanged() : error;
    });
    const went = pool ? { to: pool.address, member: to.address } : { to: to.address };
    const note = left === undefined ? {} : { note: left };
    const state = place ? 'sent' : 'checking';
    return [{ id, ...went, state, ref, ...note }] satisfies SentMessage[];
  }).catch((error: unknown) => {
    // The receiver turned private, or its fixed address closed, between the look and the write
    // (agent_messages_app_insert, 421-agent-talks.sql): the sender hears what a later send would.
    throw receiverGone(error) ? noAgent() : error;
  });
  if (sent.some(({ state }) => state === 'checking')) await queueMessageCheck(ctx, workspaceId);
  return sent;
}

/** That the row policy of agent_messages refused the insert of a send. */
const receiverGone = (error: unknown): boolean =>
  /^new row violates row-level security policy .*for table "agent_messages"$/.test(
    pgRefusal(error) ?? '',
  );

const orNull = (text: string | null | undefined) => (text ? literal(text) : null);
/** The place of a message that waits for its check: it gets one when it is delivered. */
const NOWHERE = sql`(select null::uuid as talk_id, null::uuid as job_id, null::uuid as audience_id)`;

/**
 * Whether an answer's `to` names who asked: by address, `orchestrator`, or `sub-agents`. Then the answer goes
 * to them alone, once.
 */
const namesAsker = (to: string, from: SessionRow, asker: SessionRow): boolean =>
  to === asker.address ||
  (to === 'orchestrator' && from.parentId === asker.id) ||
  (to === 'sub-agents' && asker.parentId === from.id);

/** When it names anybody else. `to` itself is not said back: through MCP it has no length limit. */
const otherThanAsker = (ref: string, asker: string): string =>
  `Question ${ref} is from ${asker}: answer it without to, and write to anyone else in a message of its own`;

/** The two sides of a message. `question`: the one it answers. `pool`: `to` is this pool's member. */
type Sides = {
  from: SessionRow;
  to: SessionRow | undefined;
  question: { id: string; fromId: string } | null;
  pool?: { id: string; address: string };
};

/** What the sender has to be, as sendMessage says it: it throws for one that is refused. */
type Sender = (from: SessionRow) => void;

/**
 * The sender's session and who `to` names, in one statement. A fixed-address-shaped name no session has can
 * be a pool's: then `to` is the member handed the message, picked by load for a `task`. The member is read as
 * any receiver, by what the sender may see.
 */
async function fromAndTo(
  tx: Tx,
  caller: Caller,
  address: string,
  to: string,
  sender: Sender,
  task: boolean,
): Promise<Sides> {
  const own = isOwn(address, caller);
  const named: SQL =
    to === 'orchestrator'
      ? sql`s.id = (select s.parent_id from agent_sessions s
                     where s.workspace_id = app_workspace_id() and ${own})`
      : sql`s.address = ${literal(to)}`;
  const [from, other] = await sessionsAt(tx, [own, named]);
  if (!from) throw await notOwn(tx, caller, address);
  sender(from);
  if (to === 'orchestrator' && !from.parentId) {
    throw new DomainError('not_found', 'You have no orchestrator');
  }
  if (!other && isFixedAddress(to)) {
    const picked = await poolMember(tx, from.id, to, task);
    if (picked) {
      const member = await sessionAt(tx, sql`s.id = ${literal(picked.sessionId)}::uuid`);
      return { from, to: member, question: null, pool: { id: picked.poolId, address: to } };
    }
  }
  return { from, to: other, question: null };
}

/** The sender's session, the question of this name, and who asked it. */
async function whoAsked(
  tx: Tx,
  caller: Caller,
  address: string,
  ref: string,
  sender: Sender,
): Promise<Sides> {
  const from = await ownSession(tx, caller, address);
  sender(from);
  const question = await openQuestion(tx, from, ref, caller.pathPrefix !== null);
  const to = await sessionAt(tx, sql`s.id = ${literal(question.fromId)}::uuid`);
  return { from, to, question };
}

/**
 * The question of this name that the sender or its session got. A session also answers for an ended sub-agent
 * of its own. `folderKey`: a key for one folder finds only a question it may hear (heard.ts). At its agent's
 * closed fixed address a teammate's question is none, in the words for a name nobody asked.
 */
async function openQuestion(
  tx: Tx,
  from: SessionRow,
  ref: string,
  folderKey: boolean,
): Promise<{ id: string; fromId: string }> {
  const heard = folderKey
    ? sql`and exists (select 1 from agent_sessions o
                       where o.id = m.to_id and ${heardBy(sql`m`, sql`o`)})`
    : sql``;
  const [question] = await tx.execute<{ id: string; fromId: string }>(sql`
    select m.id, m.from_id as "fromId" from agent_messages m
     where m.workspace_id = app_workspace_id() and m.kind = 'question' and m.ref = ${literal(ref)}
       and m.from_id <> ${literal(from.id)}
       and m.to_id = any (array(select id from agent_sessions where workspace_id = app_workspace_id()
                               and (id in (${literal(from.id)}, ${literal(from.rootId)})
                                    or (root_id = ${literal(from.id)} and state = 'ended'))))
       ${heard}
     order by m.to_id = ${literal(from.id)} desc, m.to_id = ${literal(from.rootId)} desc,
              m.created_at desc limit 1`);
  if (!question) throw new DomainError('not_found', 'No such question');
  return question;
}

const HAS_ANSWER = 'That question has its answer';
/** An answer to the question that waits for its check against the access rules. */
const waitingAnswer = (questionId: string) => sql`
  select 1 from agent_messages a where a.reply_to = ${literal(questionId)} and a.state = 'checking'`;

/** Marks a question as answered. Of two answers at once the second waits here, and finds it done. */
async function answered(tx: Tx, questionId: string): Promise<void> {
  const marked = await tx.execute(sql`
    update agent_messages set answered_at = now()
     where workspace_id = app_workspace_id() and id = ${literal(questionId)}
       and answered_at is null and not exists (${waitingAnswer(questionId)}) returning id`);
  if (marked.length === 0) throw new DomainError('conflict', HAS_ANSWER);
}

/**
 * An answer waiting for its check marks the question only when delivered (allowed.ts), so the asker sees
 * nothing of a held one. A second answer waits here for the first, then hears there is one.
 */
async function holds(tx: Tx, questionId: string): Promise<void> {
  const open = await tx.execute(sql`
    select 1 from agent_messages
     where id = ${questionId} and answered_at is null for no key update`);
  const waiting =
    open.length === 0 ? [] : await tx.execute(sql`${waitingAnswer(questionId)} limit 1`);
  if (open.length === 0 || waiting.length > 0) throw new DomainError('conflict', HAS_ANSWER);
}

/**
 * Who can be asked for an ended agent: its orchestrator, where the sender sees it and may write to it. An
 * own-only sender writes to its person's own agents alone, so a team agent's session is not offered. Not an
 * ended orchestrator, and not the sender.
 */
async function reachedAbove(
  tx: Tx,
  caller: Caller,
  from: SessionRow,
  { parentId }: SessionRow,
): Promise<string | null> {
  const parent = parentId ? await sessionAt(tx, sql`s.id = ${parentId}`) : undefined;
  const shut = from.ownOnly || caller.pathPrefix !== null;
  const reached =
    parent &&
    !parent.ended &&
    parent.id !== from.id &&
    (!shut || (await isOwnAgent(tx, from, parent)));
  return reached ? parent.address : null;
}

/** Where the answer to an agent that has ended can still go. */
const sendOn = (above: string | null): string =>
  above
    ? `Its orchestrator is ${above}: send it there with to, if it still matters`
    : 'Nobody waits for it: go on';

/**
 * What a sender is refused with. `answers`: an answer to that agent's question that waits for the access
 * check. The sender must hear it did not arrive, and where it can go; the question stays open.
 */
async function endedError(
  tx: Tx,
  caller: Caller,
  from: SessionRow,
  to: SessionRow,
  answers: boolean,
): Promise<DomainError> {
  const above = await reachedAbove(tx, caller, from, to);
  const said = `${to.address} has ended`;
  if (answers) {
    return new DomainError(
      'conflict',
      `${said}, so your answer was not delivered. ${sendOn(above)}`,
    );
  }
  return new DomainError('conflict', above ? `${said}. Its orchestrator is ${above}` : said);
}

/** What the sender of an answer hears that settled an ended agent's question. A resumed agent reads it. */
async function answeredTheGone(
  tx: Tx,
  caller: Caller,
  from: SessionRow,
  to: SessionRow,
): Promise<string> {
  const above = await reachedAbove(tx, caller, from, to);
  return `${to.address} has ended. Your answer settled its question and reaches it only if it is resumed. ${sendOn(above)}`;
}
