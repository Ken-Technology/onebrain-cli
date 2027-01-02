import { literal, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { hashField } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';
import type { SessionRow } from './sessions.ts';
import { wordsAndNames } from './stems.ts';
import type { MessageKind } from './types.ts';

// A message knows its talk the moment it is there: every writer calls placeMessage before and countMessage
// after, in the transaction that makes it `ready`. Both are definers in 421-agent-talks.sql, as the API only
// reads talks and jobs.

export const TEXT_COLUMN = 'agent_messages.text_enc';

/**
 * Where a message goes. audienceId: the workspace's id for all members, a person's id for that person alone.
 * countMessage can still move talkId, so read it from the row afterwards.
 */
export type Placed = { talkId: string | null; jobId: string | null; audienceId: string };

/**
 * Before the insert, after the text is encrypted, as it holds a lock until commit. For a notice `from` is the
 * session it is about. For several messages place all before the audit event and the first count: whoever
 * waits for a sender's lock must not hold the log's.
 */
export async function placeMessage(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  message: {
    from: Pick<SessionRow, 'id' | 'jobId'>;
    to: Pick<SessionRow, 'id' | 'jobId'>;
    kind: MessageKind;
    questionId: string | null;
    text: string;
  },
): Promise<Placed> {
  const [placed] = await tx.execute<Placed>(sql`
    select talk_id as "talkId", job_id as "jobId", audience_id as "audienceId"
      from ${await placeOf(tx, ctx, workspaceId, message)}`);
  return placed as Placed;
}

/** The call placeMessage makes, for an insert that reads its row (talk_id, job_id, audience_id) itself. */
export async function placeOf(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  message: Parameters<typeof placeMessage>[3],
): Promise<SQL> {
  const { from, to, kind, questionId } = message;
  const hash = await hashOf(tx, ctx, workspaceId, message);
  return sql`
    place_agent_message(${literal(from.id)}::uuid, ${literal(to.id)}::uuid, ${literal(kind)},
                        ${questionId && literal(questionId)}::uuid, ${hash && literal(hash)})`;
}

/** By this hash the same words to several other jobs find each other. */
const hashOf = (
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  { from, to, kind, text }: Parameters<typeof placeMessage>[3],
): Promise<string> | null =>
  kind === 'note' && from.jobId !== to.jobId
    ? hashField(tx, ctx, workspaceId, `agent-talk\n${text}`)
    : null;

/**
 * placeMessage for several messages in one statement, placed in order, each seeing what the ones before made.
 */
export async function placeMessages(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  messages: Parameters<typeof placeMessage>[3][],
): Promise<Placed[]> {
  const rows = await Promise.all(
    messages.map(async (message, n) => ({
      n,
      from: message.from.id,
      to: message.to.id,
      kind: message.kind,
      question: message.questionId,
      hash: await hashOf(tx, ctx, workspaceId, message),
    })),
  );
  const placed = await tx.execute<Placed>(sql`
    select p.talk_id as "talkId", p.job_id as "jobId", p.audience_id as "audienceId"
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
             as m (n integer, "from" uuid, "to" uuid, kind text, question uuid, hash text),
           lateral place_agent_message(m."from", m."to", m.kind, m.question, m.hash) p
     order by m.n`);
  return [...placed];
}

/** The words a message is found by. Before its audit event, whose lock the slow part of a send is then outside of. */
export async function writeWords(tx: Tx, messageId: string, text: string): Promise<void> {
  await tx.execute(writingWords(messageId, text));
}

/** writeWords as a statement, for a transaction that sends its last ones at once (Last). */
export const writingWords = (messageId: string, text: string): SQL =>
  sql`select write_agent_message_words(${literal(messageId)}::uuid, ${wordsOf(text)})`;

/** writeWords for several messages, in one statement. */
export const writingWordsOf = (messages: { id: string; text: string }[]): SQL => {
  const rows = messages.map(({ id, text }) => {
    const { words, names } = wordsAndNames(text);
    return { id, words: words.join(' '), names };
  });
  return sql`
    select write_agent_message_words(m.id, m.words, m.names)
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as m (id uuid, words text, names text[])`;
};

/**
 * The last statement of the transaction that makes a message `ready`, after its audit event; counting twice
 * counts once. `text` also writes the words (writeWords). placeMessage locks the sender only, so two messages
 * can be placed in one talk at once; counting locks the talk and the second gets a talk of its own
 * (count_agent_message).
 */
export async function countMessage(tx: Tx, messageId: string, text?: string): Promise<void> {
  await tx.execute(countingMessage(messageId, text));
}

/** countMessage as a statement, for a transaction that sends its last ones at once (Last). */
export const countingMessage = (messageId: string, text?: string): SQL =>
  text === undefined
    ? sql`select count_agent_message(${literal(messageId)}::uuid)`
    : sql`select count_agent_message(${literal(messageId)}::uuid, ${wordsOf(text)})`;

/** countMessage for several messages whose words are written, in order. */
export const countingMessages = (messageIds: string[]): SQL => sql`
  select count_agent_message(m.id)
    from unnest(${`{${messageIds.join(',')}}`}::uuid[]) with ordinality m (id, n) order by m.n`;

/**
 * What a text is found by, as agent_message_stems (421-agent-talks.sql) takes it: for a message and a
 * summary.
 */
export function wordsOf(text: string): SQL {
  const { words, names } = wordsAndNames(text);
  // Letters, digits and "-" alone, so an array's text form needs no quotes but for the word null.
  const list = names.map((name) => `"${name}"`).join(',');
  return sql`${literal(words.join(' '))}, ${literal(`{${list}}`)}::text[]`;
}
