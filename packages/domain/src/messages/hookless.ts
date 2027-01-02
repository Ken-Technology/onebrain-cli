import { type Caller, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { keyPaused, requireScope } from '../agents/scopes.ts';
import type { Ctx } from '../types.ts';
import { folderKeyHas, notTheAddress, openAddressOf, putSession, wasFixed } from './sessions.ts';
import { receivedMessages, takeMessages } from './take.ts';
import type { IncomingMessage } from './types.ts';
import { intro } from './words.ts';

/**
 * Clients with no hooks, such as claude.ai. Nothing stands beside such a session to put a message before its
 * agent or wake it: what waits comes at the end of its next call's answer, or when it asks (takeNow).
 * `clientSession` is the id /mcp gave; it proves nothing, so a session is always looked up by the caller's
 * key too.
 *
 * A caller with a fixed address is such a client with one session for good, whatever connection: the row its
 * address names, known by key or sign-in alone. An agent has its own; a person's is that of every hook-less
 * client signed in as them.
 */
const HARNESS = 'other';

/** The most characters of messages one answer carries. The first message always fits. */
export const MESSAGES_ROOM = 10_000;

// Never the session of a fixed address, nor one that was: the id a client sends proves nothing, and a
// session that gave its name back is nobody's (released in sessions.ts).
const isClient = (caller: Caller, clientSession: string): SQL => sql`
  s.workspace_id = ${caller.workspaceId} and s.principal_id = ${caller.principalId}
  and s.person_id = message_person() and s.harness = ${HARNESS}
  and s.client_session = ${clientSession} and s.client_agent = '' and not ${wasFixed(sql`s`)}`;

/**
 * The session of the caller's fixed address, `s` by id: the caller's only while of the person it counts as
 * now, and for a folder key only while the address is closed (folderKeyHas).
 */
const isFixed = (caller: Caller): SQL => sql`
  s.id = (select a.session_id from agent_addresses a
           where a.workspace_id = ${caller.workspaceId} and a.principal_id = ${caller.principalId})
  and s.workspace_id = ${caller.workspaceId} and s.principal_id = ${caller.principalId}
  and s.person_id = message_person() and s.fixed and s.state <> 'ended'
  ${caller.pathPrefix === null ? sql`` : sql`and ${folderKeyHas(sql`s`)}`}`;

// No call says whether a fixed address's session is `limited`: the database reads that from the agent's keys
// (agent_address_keys). A folder key is the address only while it is closed and gets only what its owner's
// agents wrote (heard.ts).

/** The caller's fixed address has called now: what `calledAt` of findSessions shows. */
const calledNow = (caller: Caller): SQL => sql`
  update agent_sessions s set seen_at = now(), state = 'working' where ${isFixed(caller)}`;

type Own = { address: string; intro?: string | undefined };
/** `fixed`: it is the caller's fixed address, and not the one of a client session. */
type Address = { address: string; fixed: boolean };

/**
 * What a fixed address's agent reads before messages, every time, as it often starts with nothing else: woken
 * in a conversation that knows nothing of messages or whose word counts. A client session reads it once.
 * About 115 tokens.
 */
const introAt = (address: string): string => intro({ address, orchestrator: null });

/**
 * The address the caller writes from: its fixed one, else its client session's if that ever sent. One
 * statement, which also marks the fixed address as having called.
 */
export async function clientAddress(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<string | undefined> {
  return (await ownAddress(ctx, caller, clientSession))?.address;
}

async function ownAddress(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<Address | undefined> {
  requireScope(caller, 'read');
  const fixed = sql`
    with called as (${calledNow(caller)} returning s.address)
    select address, true as fixed from called`;
  const client = sql`
    select s.address, false as fixed from agent_sessions s
     where ${isClient(caller, clientSession ?? '')}`;
  const rows = await withPrincipal(ctx.db, caller, async (tx) => {
    const found = await tx.execute<Address>(
      clientSession ? sql`${fixed} union all ${client}` : fixed,
    );
    // A folder key that would be its agent's open address, and has no session of its own to be:
    // told why, in the words every route has for it.
    if (found.length === 0 && !clientSession) {
      const open = await openAddressOf(tx, caller);
      if (open !== undefined) throw notTheAddress(open);
    }
    return found;
  });
  return rows.find((row) => row.fixed) ?? rows[0];
}

/** ownAddress, and a client session that never sent a message is registered: only then there is an `intro`. */
async function sender(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<(Own & { fixed: boolean }) | undefined> {
  const own = await ownAddress(ctx, caller, clientSession);
  if (own || !clientSession) return own;
  const card = await putSession(ctx, caller, {
    harness: HARNESS,
    session: clientSession,
    state: 'working',
  });
  return { address: card.address, intro: card.intro, fixed: false };
}

/**
 * The address it sends from. A client session's first message registers it, and only then is there an
 * `intro`. Nothing without a fixed address or client session.
 */
export async function clientSender(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<Own | undefined> {
  const own = await sender(ctx, caller, clientSession);
  return own && { address: own.address, intro: own.intro };
}

/**
 * A call of an app its person signed in with OAuth, which sent no session of ours: many send none back. Known
 * by the sign-in alone, it marks the person's address as having called, or whoever connected the app waits for
 * its first call for good (AMEM-177). It hands out nothing: such an app asks with take.
 */
export async function appCalled(ctx: Ctx, caller: Caller): Promise<void> {
  requireScope(caller, 'read');
  if (!caller.app || caller.agentMessages === false) return;
  await withPrincipal(ctx.db, caller, (tx) => tx.execute(calledNow(caller)));
}

/**
 * What waits for such a caller, handed out for good, as it cannot confirm: an answer lost on the way is lost.
 * It also says the session is there. None while messages are off or for a paused key, which could not answer.
 * Covers its fixed address and its client session. `intro` stands before a fixed address's messages.
 */
export async function takeForClient(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<{ intro?: string | undefined; messages: IncomingMessage[] }> {
  requireScope(caller, 'read');
  const none = { messages: [] };
  if (caller.agentMessages === false || caller.keyPausedAt !== undefined) return none;
  const sessions = [sql`select s.id from agent_sessions s where ${isFixed(caller)}`];
  if (clientSession) {
    sessions.push(sql`select s.id from agent_sessions s where ${isClient(caller, clientSession)}`);
  }
  const own = await withPrincipal(ctx.db, caller, (tx) =>
    tx.execute<Address & { waits: boolean }>(sql`
      update agent_sessions o set seen_at = now(), state = 'working'
       where o.id in (${sql.join(sessions, sql` union all `)})
         and (select w.agent_messages from workspaces w where w.id = ${caller.workspaceId})
      returning o.address, o.fixed,
        exists (select 1 from agent_messages m join agent_sessions t on t.id = m.to_id
                 where t.root_id = o.root_id and m.state = 'ready'
                   and m.text_enc is not null) as waits`),
  );
  const messages: IncomingMessage[] = [];
  let told: string | undefined;
  let room = MESSAGES_ROOM;
  // The fixed address first: it is what the agent is written to at.
  for (const { address, fixed, waits } of [...own].sort((a, b) => +b.fixed - +a.fixed)) {
    if (!waits || room <= 0) continue;
    const first = messages.length === 0;
    const taken = await takeFrom(ctx, caller, address, { room, first });
    if (fixed && taken.messages.length > 0) told = introAt(address);
    messages.push(...taken.messages);
    room = MESSAGES_ROOM - messages.reduce((length, { show }) => length + show.length + 1, 0);
  }
  return { intro: told, messages };
}

/**
 * What waits at one address, as much as fits `room`, marked delivered. The first always fits when `first`.
 * `more`: left for the next call.
 */
async function takeFrom(
  ctx: Ctx,
  caller: Caller,
  address: string,
  { room, first, questionsFirst }: { room: number; first: boolean; questionsFirst?: boolean },
): Promise<{ messages: IncomingMessage[]; more: number }> {
  const waiting = await takeMessages(ctx, caller, address, { questionsFirst });
  let length = 0;
  const past = waiting.findIndex(({ show }, i) => {
    length += show.length + 1; // the line end after it
    return (i > 0 || !first) && length > room;
  });
  const fit = past === -1 ? waiting : waiting.slice(0, past);
  if (fit.length === 0) return { messages: [], more: waiting.length };
  // Another call at the same moment may have taken some: each message is shown by one of them.
  const marked = await receivedMessages(ctx, caller, {
    session: address,
    ids: fit.map(({ id }) => id),
  });
  const messages = fit.filter(({ id }) => marked.includes(id));
  return { messages, more: waiting.length - fit.length };
}

/** What such a caller gets when it asks for its messages itself. */
export type TakenNow = {
  /** the address they waited at */
  address: string;
  /** What to tell the agent before them: a client session at its start, a fixed address with every message. */
  intro?: string | undefined;
  messages: IncomingMessage[];
  /** How many more wait, of the next 100: ask again. */
  more: number;
};

/**
 * What waits when such a caller asks: questions first, oldest first, as much as fits one answer, handed out
 * for good. It registers a client session that never sent, so it can be written to. Nothing without a fixed
 * address or client session. A paused key is refused as when it sends.
 */
export async function takeNow(
  ctx: Ctx,
  caller: Caller,
  clientSession: string | undefined,
): Promise<TakenNow | undefined> {
  requireScope(caller, 'read');
  if (caller.keyPausedAt !== undefined) throw keyPaused(caller.keyPausedAt);
  const own = await sender(ctx, caller, clientSession);
  if (!own) return undefined;
  const { address } = own;
  const taken = await takeFrom(ctx, caller, address, {
    room: MESSAGES_ROOM,
    first: true,
    questionsFirst: true,
  });
  const told = own.intro ?? (own.fixed && taken.messages.length > 0 ? introAt(address) : undefined);
  return { address, intro: told, ...taken };
}
