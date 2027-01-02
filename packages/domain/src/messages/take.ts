import { askAsPrincipal, asPrincipal, type Caller, literal, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { Credentials } from '../agents/keys.ts';
import { keyPaused, requireScope } from '../agents/scopes.ts';
import { KEY_ROW, type KeyRow, withFieldDecrypter } from '../crypto/fields.ts';
import { askWithCredentials } from '../identity/sign-in.ts';
import type { Ctx } from '../types.ts';
import { noAgent } from './address.ts';
import { heardBy } from './heard.ts';
import { personMessage, personWords } from './person.ts';
import { TEXT_COLUMN } from './send.ts';
import { folderKeyHas, isOwnRoot, notOwn, notTheAddress, relationOf } from './sessions.ts';
import { requireMessages } from './settings.ts';
import type { IncomingMessage, MessageKind } from './types.ts';
import { show, wakes } from './words.ts';

export type Waiting = {
  id: string;
  kind: MessageKind;
  ref: string | null;
  replyTo: string | null;
  /** Whether it replies to a question that somebody else was asked: whoever reads it waits for the answer. */
  waited: boolean | null;
  textEnc: Buffer;
  sentAt: string | Date;
  toId: string;
  toAddress: string;
  toParent: string | null;
  toPerson: string;
  agent: string;
  fromId: string | null; // null for a notice, as the next two
  fromAddress: string | null;
  fromParent: string | null;
  fromPerson: string;
  byTerminal: boolean;
  who: string | null; // null for somebody who left
  /** For an answer to a question that went through a pool (DEV-34831): the pool's address. */
  pool: string | null;
};

/** The most one read hands out: each message is decrypted into the API process's memory. */
export const MESSAGES_PAGE = 100;

/**
 * GET agent-messages/waiting: what is ready for a session of the caller and its sub-agents, oldest first, one
 * page. Reads only and records no event: what receivedMessages has not named comes again. `questionsFirst`:
 * the questions first, for a client that asks itself (takeNow in hookless.ts).
 */
export async function takeMessages(
  ctx: Ctx,
  caller: Caller,
  session: string,
  { questionsFirst = false }: { questionsFirst?: boolean | undefined } = {},
): Promise<IncomingMessage[]> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const written = new Set<string>();
  const folderKey = caller.pathPrefix !== null;
  const asked = reading(session, written, questionsFirst, folderKey);
  return handOut(
    ctx,
    written,
    session,
    folderKey,
  )(caller, await askAsPrincipal(ctx.db, caller, asked));
}

/**
 * GET agent-messages/unanswered: what a session got and has not answered, oldest first. A question is handed
 * out once, so an agent that was stopped and compacted may know nothing of one. With them those of its ended
 * sub-agents. Not settled ones, nor answers waiting for a check. Reads only.
 */
export async function unansweredMessages(
  ctx: Ctx,
  caller: Caller,
  session: string,
): Promise<IncomingMessage[]> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const written = new Set<string>();
  const folderKey = caller.pathPrefix !== null;
  const asked = reading(session, written, false, folderKey, unansweredBy);
  return handOut(
    ctx,
    written,
    session,
    folderKey,
  )(caller, await askAsPrincipal(ctx.db, caller, asked));
}

/** What unansweredMessages reads: `w` is a message and `o` its receiver, as in waitingFor. */
const unansweredBy = (root: SQL): SQL => sql`
  agent_messages w join agent_sessions o on o.id = w.to_id
                   left join agent_talks k on k.id = w.talk_id
   where w.workspace_id = app_workspace_id() and w.kind = 'question' and w.state = 'delivered'
     and w.answered_at is null and w.text_enc is not null
     and w.created_at > coalesce(k.decided_at, '-infinity')
     and o.root_id = ${root} and (o.id = o.root_id or o.state = 'ended')
     and not exists (select 1 from agent_messages a where a.reply_to = w.id and a.state = 'checking')`;

/**
 * takeMessages for an open line, which signs in again for each read, without what it `written` already. An id
 * that waits no more leaves `written`, so the set stays small.
 */
export async function takeForLine(
  ctx: Ctx,
  credentials: Credentials,
  session: string,
  written: Set<string>,
): Promise<IncomingMessage[]> {
  // Whether its key is for one folder is known only once it signed in, after the page was asked for:
  // such a key gets no line at a fixed address (handOut), where the page would have to be sorted.
  const { caller, answers } = await askWithCredentials(ctx, credentials, reading(session, written));
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  return handOut(ctx, written, session)(caller, answers);
}

/**
 * The beat of an open line: says its session is there and answers whether anything waits, so the line reads
 * only then. One statement behind the sign-in. It refuses what seenSession and the read refuse. The update
 * runs before the caller is known, so `folderKey` says whether the opening key is for one folder; then a
 * session that is not such a key's, or is while messages are off, is not seen.
 */
export async function seenForLine(
  ctx: Ctx,
  credentials: Credentials,
  session: string,
  written: Set<string>,
  folderKey: boolean,
): Promise<boolean> {
  const known = [...written];
  const { caller, answers } = await askWithCredentials(ctx, credentials, [
    sql`
      update agent_sessions s set seen_at = now()
       where ${isOwnRoot(session)} ${folderKey ? sql`and ${folderKeyHas(sql`s`)}` : sql``}
         and (select k.agent_messages from workspaces k where k.id = app_workspace_id())
      returning s.limited, s.fixed, exists (select 1 from ${waitingFor(sql`s.id`)}) as waits`,
  ]);
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const [own] = answers[0] as { limited: boolean; fixed: boolean; waits: boolean }[];
  if (!own) throw await withPrincipal(ctx.db, caller, (tx) => notOwn(tx, caller, session));
  if (own.fixed && caller.keyPausedAt !== undefined) throw keyPaused(caller.keyPausedAt);
  // What handOut tells a folder key, which gets no line at a fixed address, open or closed.
  if (caller.pathPrefix !== null && (own.fixed || !own.limited)) {
    throw own.fixed && !own.limited ? notTheAddress(session) : noAgent();
  }
  // As a read does, which there is none of now: an id that waits no more leaves `written`. Not one that
  // a read beside this has added meanwhile.
  if (!own.waits) for (const id of known) written.delete(id);
  return own.waits;
}

/**
 * What waits for session `root` and its sub-agents (`w` the message, `o` its receiver). THE ONE condition of
 * a read and of a beat. What a read holds back beyond it, a beat does not know: it then reads for nothing,
 * never too little.
 */
const waitingFor = (root: SQL): SQL => sql`
  agent_messages w join agent_sessions o on o.id = w.to_id
   where w.workspace_id = app_workspace_id() and w.state = 'ready'
     and w.text_enc is not null and o.root_id = ${root}`;

/**
 * A fixed address with a wake webhook takes one task at a time: a question behind another, or not looked at
 * yet, waits its turn (agent_wakes_settle). Answers and messages from its orchestrator are never held. A pool
 * question moving to another member (438-agent-pools.sql) is not handed out either, or two members work on
 * it. receivedMessages marks none of these.
 */
const notParked = (w: SQL): SQL => sql`
  not exists (select 1 from agent_pool_tasks pt where pt.message_id = ${w}.id and pt.state = 'move')`;
const IN_TURN = sql`(not o.fixed or (not exists (select 1 from agent_wakes k
                                                  where k.message_id = w.id and k.task
                                                    and k.state in ('new', 'waiting'))
                                    and ${notParked(sql`w`)}))`;

/**
 * One page of what waits, with the workspace key and whether the session is the caller's own. Only handed-out
 * texts are decrypted.
 */
function reading(
  session: string,
  written: ReadonlySet<string>,
  questionsFirst = false,
  folderKey = false,
  of = waitingFor,
): SQL[] {
  const known = sql`w.id = any (${literal(`{${[...written].join(',')}}`)}::uuid[])`;
  // A word of the statement: the page of a line and of GET agent-messages/waiting stays as it was.
  const first = (m: SQL) => (questionsFirst ? sql`(${m}.kind = 'question') desc, ` : sql``);
  // One statement for the page, so all of it is one moment: confirmed in between, a message would be
  // missing from a full page, and a page that is not full is the last one.
  return [
    sql`
      select m.id, m.kind, coalesce(q.ref, m.ref) as ref,
             m.reply_to as "replyTo", (q.kind = 'question' and q.to_id <> m.to_id) as waited,
             case when not one.known then m.text_enc end as "textEnc",
             m.created_at as "sentAt", t.id as "toId", t.address as "toAddress",
             t.parent_id as "toParent", t.person_id as "toPerson", t.client_agent as agent,
             f.id as "fromId", f.address as "fromAddress", f.parent_id as "fromParent",
             m.from_person_id as "fromPerson", m.by_terminal as "byTerminal", p.display_name as who,
             (select pa.address from agent_pool_tasks pt join agent_addresses pa on pa.id = pt.pool_id
               where pt.message_id = m.reply_to and m.kind = 'answer') as pool
        from (select w.id, ${known} as known,
                     row_number() over (partition by ${known}
                                        order by ${first(sql`w`)}w.created_at, w.id) as at
                from ${of(sql`(select s.id from agent_sessions s where ${isOwnRoot(session)})`)}
                 ${folderKey ? sql`and ${heardBy(sql`w`, sql`o`)}` : sql``}
                 and ${IN_TURN}) one
        join agent_messages m on m.id = one.id and (one.known or one.at <= ${MESSAGES_PAGE})
        join agent_sessions t on t.id = m.to_id
        left join agent_sessions f on f.id = m.from_id
        left join agent_messages q on q.id = m.reply_to
        left join principals p on p.id = m.from_person_id
       order by ${first(sql`m`)}m.created_at, m.id`,
    sql`
      select ${KEY_ROW}, own.limited, own.fixed
        from workspace_keys
        left join (select s.limited, s.fixed from agent_sessions s where ${isOwnRoot(session)}) own
          on true
       where workspace_id = app_workspace_id()`,
  ];
}

/** Opens and words the page that `reading` answered. */
const handOut =
  (ctx: Ctx, written: Set<string>, session: string, sorted = false) =>
  async (caller: Caller, [page, keys]: Record<string, unknown>[][]): Promise<IncomingMessage[]> => {
    // `limited` is null when the session is not the caller's agent's. A folder key takes the mail of the
    // sessions marked so only (folderKeyHas), so at its open fixed address it is refused. At a closed one it
    // is the address, but only when the page was read for such a key (`sorted`) and so holds only what it may
    // hear (heard.ts): a line signs in after it asked, and gets none there.
    const [keyRow] = keys as (KeyRow & { limited: boolean | null; fixed: boolean | null })[];
    const folderKey = caller.pathPrefix !== null;
    if (folderKey && keyRow?.fixed && keyRow.limited === false) throw notTheAddress(session);
    const mayTake = keyRow?.fixed ? sorted : keyRow?.limited === true;
    if (!keyRow || keyRow.limited === null || (folderKey && !mayTake)) {
      throw noAgent();
    }
    // A paused key takes no mail of a fixed address, as it sends none (takeNow in hookless.ts): what
    // is handed out there is not asked for again, and it could not answer. The message waits.
    if (keyRow.fixed && caller.keyPausedAt !== undefined) throw keyPaused(caller.keyPausedAt);
    const { workspaceId } = caller;
    const waiting = page as (Omit<Waiting, 'textEnc'> & { textEnc: Buffer | null })[];
    const still = new Set(waiting.map(({ id }) => id));
    for (const id of written) if (!still.has(id)) written.delete(id);
    const rows = waiting.filter((row): row is Waiting => row.textEnc !== null);
    if (rows.length === 0) return [];
    const people = await personWords((words) => asPrincipal(ctx.db, caller, words), rows);
    return withFieldDecrypter(null, { ...ctx, keyRow }, workspaceId, (decrypt) =>
      rows.map((row) => {
        const person = people.get(row.id);
        if (person) return personMessage(row, person, decrypt(TEXT_COLUMN, row.id, row.textEnc));
        const is = relationOf(
          { id: row.toId, parentId: row.toParent, personId: row.toPerson },
          { id: row.fromId ?? '', parentId: row.fromParent, personId: row.fromPerson },
        );
        // A sub-agent of the orchestrator runs the same command, with the same address. So the block
        // has another sender than that address: the agent was told that it is its orchestrator's.
        const unsure = is === 'orchestrator' && row.byTerminal;
        const relation = unsure ? 'yours' : is;
        // An answer to a question that was asked of a pool comes from the member that took it: the
        // asker reads the address it wrote to, and which member answers.
        const member = row.pool && row.fromAddress ? `${row.pool}, member ` : '';
        const from = `${unsure ? 'a terminal in ' : ''}${member}${row.fromAddress ?? ''}`;
        // No answer comes: the agent asked has ended, or the question was refused. A headless run waits for
        // it, so the CLI ends the wait on an answer with the question's name.
        const noAnswer = row.kind === 'notice' && row.replyTo !== null;
        // Or that somebody still waits for this agent's own answer, or that it and another one disagree
        // (overdue.ts): these wake it as well, and end no wait.
        const ref = row.kind === 'notice' && !row.waited ? null : row.ref;
        return {
          id: row.id,
          to: row.toAddress,
          agent: row.agent,
          kind: noAnswer && ref ? 'answer' : row.kind,
          wake: noAnswer || wakes(row.kind, relation),
          show: show({
            kind: row.kind,
            from,
            relation,
            who: row.who,
            ref,
            text: decrypt(TEXT_COLUMN, row.id, row.textEnc),
            below: row.toParent !== null,
          }),
          sentAt: new Date(row.sentAt).toISOString(),
        };
      }),
    );
  };

/**
 * POST agent-messages/received: marks what arrived so it is not sent again, and answers the ids it marked, so
 * of two calls only one gets a message. It takes rows in id order, as a session turning private does
 * (428-agent-summaries.sql), or the two could deadlock. No event.
 */
export async function receivedMessages(
  ctx: Ctx,
  caller: Caller,
  input: { session: string; ids: string[] },
): Promise<string[]> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const paused = caller.keyPausedAt !== undefined;
  // A row with no id: the session is there, and nothing was marked. Nothing is for a paused key at a
  // fixed address, which is refused as it is when it takes.
  const marked = await asPrincipal<{ id: string | null; fixed: boolean }>(
    ctx.db,
    caller,
    sql`
      with own as (select s.id, s.fixed from agent_sessions s
                    where ${isOwnRoot(input.session, caller)}),
           held as (
             select m.id from agent_messages m join agent_sessions o on o.id = m.to_id
              where m.workspace_id = app_workspace_id() and m.state = 'ready'
                and m.id = any (${literal(`{${input.ids.join(',')}}`)}::uuid[])
                and o.root_id = (select id from own)
                ${paused ? sql`and not (select fixed from own)` : sql``}
                and (not o.fixed or ${notParked(sql`m`)})
                ${caller.pathPrefix !== null ? sql`and ${heardBy(sql`m`, sql`o`)}` : sql``}
              order by m.id for no key update of m),
           marked as (
             update agent_messages m set state = 'delivered', delivered_at = now()
               from held where m.id = held.id
             returning m.id)
      select marked.id, own.fixed from own left join marked on true`,
  );
  if (marked.length === 0) {
    throw await withPrincipal(ctx.db, caller, (tx) => notOwn(tx, caller, input.session));
  }
  if (paused && marked[0]?.fixed) throw keyPaused(caller.keyPausedAt as string);
  return marked.flatMap(({ id }) => id ?? []);
}

/**
 * Calls `onReady` with '<workspace id>:<root session id>' when a message is ready, on its own connection.
 * After an interruption it listens again, and `onListening` runs each start, as what came meanwhile was not
 * heard.
 */
export async function listenForMessages(
  ctx: Pick<Ctx, 'db'>,
  onReady: (session: string) => void,
  onListening: () => void,
): Promise<void> {
  await ctx.db.$client.listen('agent_messages', onReady, onListening);
}
