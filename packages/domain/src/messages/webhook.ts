import { randomUUID } from 'node:crypto';
import { type Caller, type Tx, WAKE_FAULTS, WAKE_STATES, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError, fromDatabaseError, pgErrorCode } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { requireMessagesIn } from './settings.ts';
import type { MessageKind } from './types.ts';
import { KEY_MAX_CHARS, type WakeFault, WakeRefused, wakeTarget } from './wake-call.ts';

/**
 * The wake webhook of a fixed address: where the worker calls when a message needs the agent. Tables and
 * rules are in packages/db/sql/435-agent-webhooks.sql, the calls in wake.ts.
 *
 * Who does what (agent_webhook_right, WebhookRight here): only the person the address answers for sets it and
 * reads where it calls; a workspace admin who is not that person may switch it off or remove it and see its
 * results. An address answering for no person is set by who may name it. No key does any of it.
 *
 * It lives only while its giver could give it now (agent_webhook_gives): the worker checks before each call
 * and removes a failing one, and a team agent's goes when its person changes. Nothing here checks, so a stale
 * webhook still shows until a message needs the agent.
 *
 * The key is encrypted and shown by nothing. The address is encrypted too, as it can hold a secret, and shown
 * only to who may set it.
 */

export const WEBHOOK_URL_COLUMN = 'agent_webhooks.url_enc';
export const WEBHOOK_KEY_COLUMN = 'agent_webhooks.key_enc';

/** How many of the last calls a webhook is shown with. */
export const CALLS_SHOWN = 20;

/** What a bearer may be made of: one or more visible ASCII characters, with no space. */
const KEY = /^[\x21-\x7e]+$/;

export type WebhookInput = {
  /** Where to call. A new one comes with its key. */
  url?: string | undefined;
  /** What the call carries as its bearer. Never answered back. */
  key?: string | undefined;
  /** Off: nothing is called, and the setting stays. A set without it switches it on. */
  on?: boolean | undefined;
  oneAtATime?: boolean | undefined;
  /** After this long a question that got no answer gives its turn to the next one. */
  taskMinutes?: number | undefined;
  /**
   * The call carries the message's text. Only the person the address answers for switches it on, and only for
   * an address they gave themselves, now or before.
   */
  sendText?: boolean | undefined;
};

/** What the caller is to a webhook, as agent_webhook_right says it. */
type WebhookRight = 'own' | 'team' | 'admin';

/** One call, as the webhook is shown with it: ids, times and numbers. */
export type WakeCall = {
  id: string;
  /** What it was for. `test` is kept for a call that is for no message. */
  kind: MessageKind | 'test';
  state: (typeof WAKE_STATES)[number];
  at: string;
  /** The last try, null while there was none. */
  calledAt: string | null;
  tries: number;
  /** What the last try answered, null when no answer came. */
  status: number | null;
  /** Why the last try failed, null when it was taken or there was none. */
  fault: WakeFault | null;
  /** Its place in line when it had to wait: 2 for the first that waits. */
  place?: number;
};

export type Webhook = {
  /** The fixed address it wakes. */
  address: string;
  /** Where it calls. Only for who may set it: not for an admin who is not the person it answers for. */
  url?: string;
  on: boolean;
  oneAtATime: boolean;
  taskMinutes: number;
  sendText: boolean;
  /** Only while it is off: `failed` when it switched itself off after a day of failed calls. */
  offWhy?: 'failed';
  offAt?: string;
  /** The first failed call since the last one that was taken. */
  failingSince?: string;
  setAt: string;
  /** Questions that have their turn now, and those that wait in line. */
  open: number;
  waiting: number;
  /** Nothing is called and what came waits, as every key of the agent is paused, expired or revoked. */
  held: boolean;
  /** The last calls, newest first, CALLS_SHOWN at most. */
  calls: WakeCall[];
};

/** Whose address it is: an agent of the workspace, or a member. */
export type WebhookOf = { kind: 'agent' | 'member'; id: string };

const noAddress = () =>
  new DomainError('conflict', 'Give it a fixed address first: a webhook wakes an address');
const noWebhook = () => new DomainError('not_found', 'It has no webhook');
const notTheirs = () =>
  new DomainError(
    'forbidden',
    'Only the person this address answers for sets its webhook. A workspace admin can switch it off (on: false) or remove it',
  );
const forbidden = () => new DomainError('forbidden', 'You may not change this');

/** A bearer as it goes into a header: trimmed, and refused when it could not stand in one. */
function readKey(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > KEY_MAX_CHARS || !KEY.test(key)) {
    throw new DomainError(
      'invalid_request',
      `The key is 1 to ${KEY_MAX_CHARS} characters without spaces, as it goes after "Bearer"`,
    );
  }
  return key;
}

const iso = (at: string | Date | null): string | null =>
  at === null ? null : new Date(at).toISOString();

type Row = {
  id: string;
  address: string;
  urlEnc: Buffer;
  enabled: boolean;
  oneAtATime: boolean;
  taskMinutes: number;
  sendText: boolean;
  offWhy: 'failed' | null;
  offAt: string | Date | null;
  failingSince: string | Date | null;
  updatedAt: string | Date;
  open: number;
  waiting: number;
  takes: boolean;
  right: WebhookRight | null;
};

/**
 * A principal's webhook as this caller sees it: the address only for who may set it (agent_webhook_right).
 */
async function readWebhook(tx: Tx, ctx: Ctx, caller: Caller, of: WebhookOf): Promise<Webhook> {
  const [row] = await tx.execute<Row>(sql`
    select h.id, a.address, h.url_enc as "urlEnc", h.enabled, h.one_at_a_time as "oneAtATime",
           h.task_minutes as "taskMinutes", h.send_text as "sendText", h.off_why as "offWhy",
           h.off_at as "offAt", h.failing_since as "failingSince", h.updated_at as "updatedAt",
           (select count(*)::int from agent_wakes k
             where k.address_id = a.id and k.task and k.closed_at is null
               and k.state in ('due', 'called')) as open,
           (select count(*)::int from agent_wakes k
             where k.address_id = a.id and k.state in ('new', 'waiting')) as waiting,
           agent_address_takes(a.id) as takes,
           agent_webhook_right(a.principal_id) as "right"
      from agent_addresses a join agent_webhooks h on h.address_id = a.id
     where a.workspace_id = ${caller.workspaceId} and a.principal_id = ${of.id}`);
  if (!row) throw noWebhook();
  if (row.right === null) throw forbidden();
  const url =
    row.right === 'admin'
      ? undefined
      : await decryptField(tx, ctx, caller.workspaceId, WEBHOOK_URL_COLUMN, row.id, row.urlEnc);
  const calls = await tx.execute<{
    id: string;
    kind: MessageKind | null;
    state: WakeCall['state'];
    at: string | Date;
    calledAt: string | Date | null;
    tries: number;
    status: number | null;
    fault: WakeFault | null;
    place: number | null;
  }>(sql`
    select k.id, m.kind, k.state, k.created_at as at, k.called_at as "calledAt", k.attempts as tries,
           k.status, k.fault, k.place
      from agent_wakes k
      join agent_addresses a on a.id = k.address_id
      left join agent_messages m on m.workspace_id = k.workspace_id and m.id = k.message_id
     where a.workspace_id = ${caller.workspaceId} and a.principal_id = ${of.id}
     order by k.created_at desc, k.id desc limit ${CALLS_SHOWN}`);
  const offAt = iso(row.offAt);
  const failingSince = iso(row.failingSince);
  return {
    address: row.address,
    ...(url === undefined ? {} : { url }),
    on: row.enabled,
    oneAtATime: row.oneAtATime,
    taskMinutes: row.taskMinutes,
    sendText: row.sendText,
    ...(!row.enabled && row.offWhy ? { offWhy: row.offWhy } : {}),
    ...(!row.enabled && offAt ? { offAt } : {}),
    ...(failingSince ? { failingSince } : {}),
    setAt: iso(row.updatedAt) as string,
    open: row.open,
    waiting: row.waiting,
    held: !row.takes,
    calls: calls.map(({ kind, at, calledAt, place, ...call }) => ({
      ...call,
      // A call for no message is a test. One whose message is gone reads as a note: it woke nobody twice.
      kind: kind ?? 'test',
      at: iso(at) as string,
      calledAt: iso(calledAt),
      ...(place === null ? {} : { place }),
    })),
  };
}

/**
 * Sets a principal's webhook and answers it. `may` checks, in the caller's transaction, that the caller may
 * name the address. agent_webhook_right is asked here for the reason and again by set_agent_webhook: an admin
 * not the address's person only switches it off. Internal: routes call setAgentWebhook and
 * setMemberWebhook.
 *
 * A new address is resolved outside the transaction and refused unless every address is public (wakeTarget),
 * checked again before each call. It always comes with its key, so nobody points a stored key at their own
 * address. Message text is switched on only with an address in the same call or one the same person gave.
 */
export async function putWebhook(
  ctx: Ctx,
  caller: Caller,
  of: WebhookOf,
  input: WebhookInput,
  may: (tx: Tx) => Promise<void>,
): Promise<Webhook> {
  const { workspaceId } = caller;
  const key = input.key === undefined ? undefined : readKey(input.key);
  if ((input.url === undefined) !== (key === undefined)) {
    throw new DomainError(
      'invalid_request',
      'An address and its key come together: give both, or neither to keep them',
    );
  }
  const before = await withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await may(tx);
    const [row] = await tx.execute<{
      address: string;
      id: string | null;
      right: WebhookRight | null;
      urlMine: boolean;
    }>(sql`
      select a.address, h.id, agent_webhook_right(a.principal_id) as "right",
             coalesce(h.set_by = app_principal_id(), false) as "urlMine"
        from agent_addresses a left join agent_webhooks h on h.address_id = a.id
       where a.workspace_id = ${workspaceId} and a.principal_id = ${of.id}`);
    if (!row) throw noAddress();
    return row;
  });
  if (before.right === null) throw forbidden();
  const { on: off, ...rest } = input;
  if (
    before.right === 'admin' &&
    (off !== false || Object.values(rest).some((value) => value !== undefined))
  ) {
    throw notTheirs();
  }
  if (input.sendText === true && before.right !== 'own') {
    throw new DomainError(
      'forbidden',
      'Only the person this address answers for puts the text of their messages into the call',
    );
  }
  if (before.id === null && input.url === undefined) {
    throw new DomainError('invalid_request', 'A new webhook needs its address (url) and its key');
  }
  if (input.sendText === true && input.url === undefined && !before.urlMine) {
    throw new DomainError(
      'invalid_request',
      'Somebody else gave the address it calls now: give the address (url) and its key together with sendText',
    );
  }
  let url: string | undefined;
  if (input.url !== undefined) {
    try {
      const allowPrivate = ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE;
      url = (await wakeTarget(input.url.trim(), { allowPrivate })).url.href;
    } catch (error) {
      if (error instanceof WakeRefused) throw new DomainError('invalid_request', error.message);
      throw error;
    }
  }
  const id = before.id ?? randomUUID();
  return withPrincipal(ctx.db, caller, async (tx) => {
    await may(tx);
    const sealed = async (column: string, text: string | undefined) =>
      text === undefined
        ? null
        : Buffer.from(await encryptField(tx, ctx, workspaceId, column, id, text));
    // A set without `on` switches it on. An admin who is not its person only ever switches it off.
    const on = input.on ?? true;
    await tx
      .execute(
        sql`select set_agent_webhook(${of.id}::uuid, ${id}::uuid,
                                     ${await sealed(WEBHOOK_URL_COLUMN, url)}::bytea,
                                     ${await sealed(WEBHOOK_KEY_COLUMN, key)}::bytea, ${on}::boolean,
                                     ${input.oneAtATime ?? null}::boolean,
                                     ${input.taskMinutes ?? null}::integer,
                                     ${input.sendText ?? null}::boolean)`,
      )
      .catch((error: unknown) => {
        const code = pgErrorCode(error);
        if (code === '23503') throw noAddress();
        // Somebody else set or removed it since the look above: the key was sealed for another row.
        if (code === '40001' || code === '22023' || code === '23505') {
          throw new DomainError('conflict', 'The webhook was changed meanwhile. Set it again');
        }
        throw fromDatabaseError(error) ?? error;
      });
    const webhook = await readWebhook(tx, ctx, caller, of);
    await recordAudit(tx, caller, {
      action: 'agent.webhook',
      resourceKind: of.kind,
      resourceId: of.id,
      // Never the address or the key: only that they are new.
      detail: {
        address: webhook.address,
        on: webhook.on,
        oneAtATime: webhook.oneAtATime,
        taskMinutes: webhook.taskMinutes,
        sendText: webhook.sendText,
        newUrl: url !== undefined,
      },
    });
    return webhook;
  });
}

/**
 * The webhook for who may name the address: with the URL for who may set it. Not found when there is none.
 */
export async function showWebhook(
  ctx: Ctx,
  caller: Caller,
  of: WebhookOf,
  may: (tx: Tx) => Promise<void>,
): Promise<Webhook> {
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await may(tx);
    const webhook = await readWebhook(tx, ctx, caller, of);
    await recordAudit(tx, caller, {
      action: 'agent.webhook.read',
      resourceKind: of.kind,
      resourceId: of.id,
      detail: { address: webhook.address },
    });
    return webhook;
  });
}

/**
 * Removes a webhook with its key. Waiting calls are not made and their askers are told. Not found when there
 * is none.
 */
export async function dropWebhook(
  ctx: Ctx,
  caller: Caller,
  of: WebhookOf,
  may: (tx: Tx) => Promise<void>,
): Promise<void> {
  await withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await may(tx);
    const [gone] = await tx
      .execute<{ gone: boolean }>(sql`select remove_agent_webhook(${of.id}::uuid) as gone`)
      .catch((error: unknown) => {
        throw fromDatabaseError(error) ?? error;
      });
    if (!gone?.gone) throw noWebhook();
    await recordAudit(tx, caller, {
      action: 'agent.webhook',
      resourceKind: of.kind,
      resourceId: of.id,
      detail: { removed: true },
    });
  });
}

/** The states a call can be in and why one failed, for the API's schema. */
export { WAKE_FAULTS, WAKE_STATES };
