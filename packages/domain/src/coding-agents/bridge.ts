import { log } from '@onebrain/core';
import { AGENT_SCOPES, type Caller, principals, withPrincipal } from '@onebrain/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { AGENT_OPERATIONS, agentOperation, changesSomething } from './operations.ts';
import type { AgentOperation } from './row.ts';

/** What a person used, as the coding agents write it next to a change. `ui` is their own page. */
export type AgentSurface = 'mcp' | 'cli' | 'agent' | 'system';
/** An answer, under the version of its form. The rest of it is the coding agents' own. */
export type AgentAnswer = { v: 1; [field: string]: unknown };
type Args = Record<string, unknown>;
/** What a call comes with, beside its caller and its input: callAgents says what each is for. */
export type AgentAccess = {
  surface: AgentSurface;
  away?: <T>(work: () => Promise<T>) => Promise<T>;
  left?: AbortSignal;
  chat?: string | null;
};
type Bridge = { url: string; key: string };

/** A chat's id as they make it, like 261230-k3f9qa: no l, o, 0 or 1. */
export const AGENT_CHAT_ID = /^\d{6}-[a-km-np-z2-9]{6}$/;

/** The largest answer read: a thread with its events is well under it. */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/** The largest call they get: nginx in front of them takes 1 MB, and answers more with a page of its own. */
const MAX_CALL_BYTES = 1024 * 1024;

/** Their server refuses with these alone. Any other word of it is no answer. */
const REFUSALS = [
  'invalid_request',
  'insufficient_scope',
  'forbidden',
  'not_found',
  'conflict',
  'stale_cursor',
  'limit_exceeded',
  'unavailable',
] as const;
const Answer = z.discriminatedUnion('ok', [
  z.object({
    v: z.literal(1),
    ok: z.literal(true),
    result: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  }),
  z.object({
    v: z.literal(1),
    ok: z.literal(false),
    error: z.object({ code: z.enum(REFUSALS), message: z.string().min(1) }),
  }),
]);

/** Where the coding agents of this workspace are, or null: one workspace of a server has them. */
function bridgeOf({ env }: Pick<Ctx, 'env'>, caller: Caller): Bridge | null {
  const { CODING_AGENTS_URL: url, CODING_AGENTS_KEY: key, CODING_AGENTS_WORKSPACE: id } = env;
  return url && key && id === caller.workspaceId ? { url, key } : null;
}

/** The operation, or what refuses it to this caller: no coding agents here, no such one, no scope. */
export function requireAgentOperation(
  ctx: Pick<Ctx, 'env'>,
  caller: Caller,
  op: string,
): { bridge: Bridge; operation: AgentOperation } {
  const bridge = bridgeOf(ctx, caller);
  if (!bridge) throw new DomainError('not_found', 'There are no coding agents in this workspace');
  const operation = agentOperation(op);
  if (!operation) throw new DomainError('not_found', 'The coding agents have no such operation');
  requireScope(caller, operation.scope);
  return { bridge, operation };
}

/** The scopes over the coding agents a caller may use now: a paused key only looks (requireScope). */
const scopesNow = ({ scopes, keyPausedAt }: Caller) =>
  AGENT_SCOPES.filter(
    (scope) => scopes.includes(scope) && (keyPausedAt === undefined || scope === 'agents:read'),
  );

/** The operations open to this caller now: none where there are no coding agents. */
export function agentOperationsFor(ctx: Pick<Ctx, 'env'>, caller: Caller): AgentOperation[] {
  const open = bridgeOf(ctx, caller) ? scopesNow(caller) : [];
  return AGENT_OPERATIONS.filter(({ scope }) => open.includes(scope));
}

/** The surface of a call: the command or MCP, else an agent's key or a person's own sign-in. */
export function surfaceOf({ via, kind }: Caller): AgentSurface {
  if (via === 'cli' || via === 'mcp') return via;
  return kind === 'user' ? 'system' : 'agent';
}

/**
 * One call to the coding agents' own server, made for a person (the one signed in, or a key's owner). That
 * server checks again and has the last word, and nothing it answers is trusted for its form.
 *
 * `away` runs the wait outside what the caller holds, like a slot of the API's gate; no transaction is open
 * then. `left` aborts when nobody waits any more: a look ends, a change goes on, as it may have been made.
 * `chat` is what the calling agent says its chat is: a record that gives no right.
 */
export async function callAgents(
  ctx: Ctx,
  caller: Caller,
  op: string,
  input: unknown,
  { surface, away = (work) => work(), left, chat = null }: AgentAccess,
): Promise<AgentAnswer> {
  const { bridge, operation } = requireAgentOperation(ctx, caller, op);
  const parsed = operation.input.safeParse(input);
  if (!parsed.success) throw new DomainError('invalid_request', z.prettifyError(parsed.error));
  if (chat !== null && !AGENT_CHAT_ID.test(chat)) {
    throw new DomainError('invalid_request', 'The chat a call comes from has no such id');
  }
  const { idempotency_key: once = null, ...args } = parsed.data as Args;
  if (args.mode === 'bypass') requireScope(caller, 'agents:admin'); // full access to a server
  const person = await personOf(ctx, caller);
  if (!person) {
    throw new DomainError(
      'forbidden',
      'The coding agents act for a person, and this agent has no owner. Use a key of an agent of your own',
    );
  }
  const body = JSON.stringify({
    v: 1,
    op,
    args,
    once,
    caller: {
      person,
      scopes: scopesNow(caller),
      surface,
      agent: caller.kind === 'agent' ? caller.displayName : null,
      chat,
    },
  });
  const size = Buffer.byteLength(body);
  if (size > MAX_CALL_BYTES) throw new DomainError('invalid_request', tooLarge(op, args, size));
  const change = changesSomething(operation, args);
  // Whose key it was, by the id an admin sees: with it a change is traced to the key that made it.
  const { keyId } = caller;
  const by = { surface, ...(chat ? { from: chat } : {}), ...(keyId ? { keyId } : {}) };
  try {
    const result = await away(() => ask(bridge, operation, body, change ? undefined : left));
    const answer: AgentAnswer = Array.isArray(result)
      ? { v: 1, [op]: result }
      : { ...result, v: 1 };
    if (change) await record(ctx, caller, op, { ...namesOf(operation, args, answer), ...by });
    return answer;
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== 'unavailable' || !change) throw error;
    // It may have been made: the log says so, and the caller how to find out.
    await record(ctx, caller, op, { ...namesOf(operation, args), ...by, answered: false });
    const next = once
      ? 'It may still happen. Send it again with the same idempotency_key to get its answer.'
      : 'It may still happen, so look before you ask again.';
    throw new DomainError('unavailable', `${error.message.replace(/[.\s]*$/, '.')} ${next}`);
  }
}

/** Why a call does not go out, in sizes as the page says them: 1 KB is 1,000 bytes. */
function tooLarge(op: string, { name, content, text }: Args, size: number): string {
  const kb = (bytes: number) => `${Math.round(bytes / 1000).toLocaleString('en-US')} KB`;
  const most = 'one call takes up to 1,048 KB'; // MAX_CALL_BYTES, and never a byte more than it
  if (op !== 'file_add') return `This call is ${kb(size)}, and ${most}.`;
  const file =
    typeof content === 'string'
      ? Buffer.byteLength(content, 'base64')
      : Buffer.byteLength(String(text));
  return `${String(name).slice(0, 80)} is ${kb(file)}, and its call ${kb(size)}: ${most}, which is a file of about 780 KB in base64. A person can attach a larger one on the page.`;
}

/** The address of the person a call is made for, or null for an agent without an owner. */
async function personOf(ctx: Ctx, caller: Caller): Promise<string | null> {
  if (caller.kind === 'user') return caller.email;
  const owner = caller.ownerPrincipalId;
  if (!owner) return null;
  const [row] = await withPrincipal(ctx.db, caller, (tx) =>
    tx.select({ email: principals.email }).from(principals).where(eq(principals.id, owner)),
  );
  return row?.email ?? null;
}

/**
 * A refusal keeps its code and words, everything else is `unavailable`. The log says what was wrong, never
 * what was sent or answered.
 */
async function ask(
  { url, key }: Bridge,
  { op, limitMs }: AgentOperation,
  body: string,
  left?: AbortSignal,
) {
  const none = (why: string, fields: Record<string, unknown> = {}) => {
    log.warn(why, { op, ...fields });
    return new DomainError('unavailable', 'The coding agents did not answer.');
  };
  const ending = new AbortController();
  const { signal } = ending;
  const late = () => ending.abort(new DOMException('No answer in time', 'TimeoutError'));
  const timer = setTimeout(late, limitMs);
  const leave = () => ending.abort(left?.reason);
  left?.addEventListener('abort', leave, { once: true });
  let status: number;
  let text: string | null;
  try {
    if (left?.aborted) leave();
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body,
      redirect: 'error', // the key goes to this address and no other
      signal,
    });
    status = response.status;
    text = await textOf(response, signal);
  } catch (error) {
    // No fault of theirs, and nobody reads it: the API answers 499.
    if (left?.aborted) throw new DOMException('Nobody waits for the answer', 'AbortError');
    const { name, cause } = error as { name?: string; cause?: { code?: string } };
    throw none('The coding agents did not answer', { error: name, code: cause?.code });
  } finally {
    clearTimeout(timer);
    left?.removeEventListener('abort', leave);
  }
  if (status === 401) throw none('The coding agents refused CODING_AGENTS_KEY', { status });
  if (text === null) throw none('The coding agents answered too much', { status });
  let answer: z.infer<typeof Answer>;
  try {
    answer = Answer.parse(JSON.parse(text));
  } catch {
    throw none('The coding agents answered in another form', { status });
  }
  if (answer.ok !== (status === 200)) {
    throw none('The coding agents answered with a status that says otherwise', { status });
  }
  if (!answer.ok) throw new DomainError(answer.error.code, answer.error.message);
  return answer.result;
}

/**
 * Null when the answer is too large. Read piece by piece: Node's fetch does not always end a stalled body
 * when its signal fires.
 */
async function textOf(response: Response, signal: AbortSignal): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    if (signal.aborted) stop();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Buffer.concat(pieces).toString('utf8');
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) return null;
      pieces.push(value);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

/** The fields of a call that are a name or an id. Never a prompt, a title, a key or an answer in words. */
const NAMES = 'action mode harness model account repo box server name skill option do'.split(' ');
/** A name has no space in it, so a sentence is none, wherever somebody wrote it. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' && /^\S{1,200}$/.test(value);

/** What the audit log keeps of a call: the chat it was about, the one it made, and the names in it. */
function namesOf({ scope }: AgentOperation, args: Args, answer?: AgentAnswer) {
  const about = args.parent ?? args.id;
  // A webhook that `set` made is the one its answer has.
  const [hook] = args.action === 'set' && Array.isArray(answer?.webhooks) ? answer.webhooks : [];
  const got = (answer?.chat as { id?: unknown } | undefined)?.id ?? hook?.id;
  const found = {
    // The id of a webhook or of a sign-in is no chat's.
    [scope === 'agents:admin' ? 'id' : 'chat']: about ?? got,
    made: about !== undefined && got !== about ? got : undefined,
    file: (answer?.file as { id?: unknown } | undefined)?.id,
    ...Object.fromEntries(NAMES.map((name) => [name, args[name]])),
  };
  return Object.fromEntries(Object.entries(found).filter(([, value]) => isName(value)));
}

/**
 * The one audit event of a change, in its own transaction: the change was made on another server. A failure
 * is logged, never thrown, or the caller would make the change again.
 */
async function record(ctx: Ctx, caller: Caller, op: string, detail: Record<string, unknown>) {
  try {
    await withPrincipal(ctx.db, caller, (tx) =>
      recordAudit(tx, caller, {
        action: `coding_agent.${op}`,
        resourceKind: 'coding_agent',
        detail,
      }),
    );
  } catch (error) {
    log.error('Could not write the audit event of a change by the coding agents', {
      requestId: caller.requestId,
      op,
      name: (error as Error).name,
      code: pgErrorCode(error),
    });
  }
}
