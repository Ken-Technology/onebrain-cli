import { setMaxListeners } from 'node:events';
import { type JobSender, log } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { pgErrorCode } from '../errors.ts';
import { uuids } from '../loop/uuids.ts';
import type { WorkerDeps } from '../types.ts';
import { queueMessageCheck } from './allowed.ts';
import { movePoolTasks } from './pool-move.ts';
import { TEXT_COLUMN } from './talks.ts';
import type { MessageKind } from './types.ts';
import {
  CALL_TIMEOUT_MS,
  callWebhook,
  type Resolve,
  type WakeAnswer,
  type WakeFault,
  wakeTarget,
} from './wake-call.ts';
import { live, writeNotice } from './wake-notice.ts';
import { WEBHOOK_KEY_COLUMN, WEBHOOK_URL_COLUMN } from './webhook.ts';
import { refusal } from './words.ts';

/**
 * The worker's side of the wake webhook. Never inside a send: a send leaves one row and a NOTIFY
 * (packages/db/sql/435-agent-webhooks.sql) that the worker hears, and every minute it also looks for what it
 * did not hear. A pass for one workspace is beginWakes.
 *
 * ONE ADDRESS, ONE LANE. The calls of an address go out in the order they are due, CALLS_AT_ONCE side by
 * side. A pass waits for no lane, so a receiver that hangs holds up the calls of its own address alone. A
 * lane that is out is known to this process alone (busyIn): another worker is kept off its rows by their
 * lease.
 *
 * ONE TELL A PASS. Only a pass tells, never a lane: telling reads all the workspace has to hear, and many
 * lanes failing together would fill the pool that every job of the worker shares. A lane that left somebody
 * to tell says that its line moved, and whoever follows the pass makes the next one.
 *
 * WHEN THE WORKER STOPS (`signal`), no further call is taken and an open request is cut and not written: its
 * row stays taken for LEASE_SECONDS and is then called again, with one try counted. So a hanging receiver
 * holds a stop up no longer than a database write.
 *
 * Two workers at once, as in a deploy, call nothing twice: a call is taken with its row locked. Logs ids,
 * counts and a status, never an address, a key or a text.
 */

/**
 * How long after a failed try the next one goes out, five tries in all over about 13 minutes, so a routine
 * that is paused or over its hourly limit for a moment is reached by a later one.
 */
export const WAKE_RETRY_SECONDS = [5, 30, 120, 600] as const;
/** How long a call stays taken by the worker that makes it: longer than one try can last. */
const LEASE_SECONDS = 60;
/** How many calls of one address go out at once. */
const CALLS_AT_ONCE = 20;
/**
 * How many askers a pass reads at a time. It bounds nothing: a pass reads page after page until one is short.
 */
const TOLD_AT_ONCE = 50;

export type WakeRun = {
  /** rows the pass decided on */
  settled: number;
  /** notices written, to askers and owners */
  told: number;
  /** calls the webhook took */
  called: number;
  /** tries that failed, whether another one follows or not */
  failed: number;
  /** In how many milliseconds the next try of a failed call is due, when one is: the caller comes back then. */
  againInMs: number | null;
};

export type WakeOptions = {
  /** The worker stops: see WHEN THE WORKER STOPS above. */
  signal?: AbortSignal | undefined;
  /** For tests: a name's addresses. */
  resolve?: Resolve;
  /** For tests: the seconds between tries. */
  retrySeconds?: readonly number[];
  /** For tests: how long one try may take. */
  timeoutMs?: number;
};

/** The body of one call. Small on purpose: nobody knows the most a receiver takes. */
export type WakeBody = {
  event: 'message';
  workspace: string;
  /** The fixed address that is woken. */
  to: string;
  /** The message's id, which the same call has on every try. */
  id: string;
  kind: MessageKind;
  /** A question's short name, and for an answer the name of the question it answers. Else null. */
  ref: string | null;
  from: { address: string | null; kind: 'agent' | 'person' | 'one-brain' };
  /** Only where the webhook's owner asked for it. */
  text?: string;
};

const SWITCHED_ON = sql`(select w.id from workspaces w where w.id = app_workspace_id() and w.agent_messages)`;

/**
 * Workspaces where a webhook or an unfinished pool question has something to do. Ids only, from two definers.
 */
export async function wakeWorkspaces(deps: { db: Db }): Promise<string[]> {
  const rows = await deps.db.execute<{ id: string }>(
    sql`select agent_wakes_pending() as id union select agent_pool_pending()`,
  );
  return rows.map(({ id }) => id);
}

/** What came of the calls of one address in one pass. `moved`: a turn ended, so its line may go on. */
type LaneRun = Pick<WakeRun, 'told' | 'called' | 'failed' | 'againInMs'> & { moved: boolean };

/**
 * `calls`: the end of each address's lane. If looking for more calls failed, one of them rejects with why,
 * after the lanes that had started. None of them is ever without a handler. `againInMs`: when a pool member
 * can take a waiting question again by time alone, else null.
 */
export type WakePass = {
  settled: number;
  told: number;
  againInMs: number | null;
  calls: Promise<LaneRun>[];
};

/** The worker's, and where it has one, its queue: a question that moved is checked the sooner. */
export type WakeDeps = WorkerDeps & { queue?: JobSender };

/**
 * The addresses with calls out in this process, per database handle. `skipped`: a pass left the address to
 * its lane meanwhile, so the lane looks once more before it ends, or a call that came due then would wait for
 * the minute's job.
 */
type Out = { skipped: boolean };
const busy = new WeakMap<object, Map<string, Out>>();
function busyIn(deps: WorkerDeps): Map<string, Out> {
  let out = busy.get(deps.db);
  if (!out) {
    out = new Map();
    busy.set(deps.db, out);
  }
  return out;
}

/** Every open call listens to the stop signal, and Node warns of a leak from the eleventh listener on. */
const heardByMany = new WeakSet<AbortSignal>();
function manyHear(signal: AbortSignal | undefined): void {
  if (!signal || heardByMany.has(signal)) return;
  heardByMany.add(signal);
  setMaxListeners(0, signal);
}

/**
 * One pass for one workspace, as far as the database goes: pool questions move off members that cannot take
 * them (pool-move.ts), askers who must wait or cannot be woken and owners of a webhook that switched itself
 * off are told, and the due calls are started, one lane per address. A webhook whose giver could not give it
 * now is removed before anything of it is due.
 *
 * It waits for no call, and leaves an address whose calls are still out to them. Null while the workspace has
 * messages off.
 *
 * It throws for what fails before a call is looked for. A later failure is the last of `calls`, so the lanes
 * that started still end. A lane can fail before anybody follows it, and Node ends the process for an
 * unhandled rejection, so each promise gets a handler as it is made.
 */
export async function beginWakes(
  deps: WakeDeps,
  workspaceId: string,
  options: WakeOptions = {},
): Promise<WakePass | null> {
  const settle = (what: 'pool' | 'wakes') =>
    withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      const [row] = await tx.execute<{ settled: number }>(
        what === 'pool'
          ? sql`select agent_pool_settle() as settled where app_workspace_id() = ${SWITCHED_ON}`
          : sql`select agent_wakes_settle() as settled where app_workspace_id() = ${SWITCHED_ON}`,
      );
      return row;
    });
  const pools = await settle('pool');
  if (!pools) return null;
  const pool = await movePoolTasks(deps, workspaceId, undefined, options.signal);
  // The minute's run queues a check that nobody queued (checkForBoard): this only makes it sooner.
  if (pool.checking > 0 && deps.queue) await queueMessageCheck({ queue: deps.queue }, workspaceId);
  const on = await settle('wakes');
  if (!on) return null;
  manyHear(options.signal);
  const pass: WakePass = {
    settled: pools.settled + on.settled,
    told: pool.told + (await tell(deps, workspaceId, options.signal)),
    againInMs: pool.againInMs,
    calls: [],
  };
  const begun = (calls: Promise<LaneRun>): void => {
    // Whoever follows the pass hears of it too (passes, the worker's listener): this one is for
    // the time until they do.
    calls.catch(() => {});
    pass.calls.push(calls);
  };
  const out = busyIn(deps);
  try {
    for (;;) {
      if (options.signal?.aborted) break;
      // Said before the look, so a lane that ends during it knows that it was passed by.
      for (const lane of out.values()) lane.skipped = true;
      const calls = await takeCalls(deps, workspaceId, { except: [...out.keys()] });
      const byAddress = new Map<string, Taken[]>();
      for (const call of calls) {
        byAddress.set(call.addressId, [...(byAddress.get(call.addressId) ?? []), call]);
      }
      for (const [addressId, first] of byAddress) {
        begun(lane(deps, workspaceId, addressId, first, options));
      }
      if (calls.length < CALLS_AT_ONCE) break;
    }
  } catch (error) {
    begun(Promise.reject(error));
  }
  return pass;
}

/**
 * The calls of one address: side by side, each written as it ends, then the next ones while the last batch
 * was full or a pass left some to it. It tells nobody (ONE TELL A PASS). The address stays out (busyIn) from
 * its first line to its end.
 */
async function lane(
  deps: WorkerDeps,
  workspaceId: string,
  addressId: string,
  first: Taken[],
  options: WakeOptions,
): Promise<LaneRun> {
  const run: LaneRun = { told: 0, called: 0, failed: 0, againInMs: null, moved: false };
  const out = busyIn(deps);
  const mine: Out = { skipped: false };
  out.set(addressId, mine);
  try {
    await laneCalls(deps, workspaceId, addressId, first, options, run, mine);
    // A pass came by during the last look: what it left is found by the next one.
    if (mine.skipped) run.moved = true;
  } finally {
    out.delete(addressId);
  }
  return run;
}

async function laneCalls(
  deps: WorkerDeps,
  workspaceId: string,
  addressId: string,
  first: Taken[],
  options: WakeOptions,
  run: LaneRun,
  mine: Out,
): Promise<void> {
  for (let calls = first; calls.length > 0; ) {
    await Promise.all(
      calls.map(async (call) => {
        const answer = await makeCall(call, deps, options);
        // Cut by the worker's stop: the row comes back when its lease is over.
        if (answer === null) return;
        const retry = (options.retrySeconds ?? WAKE_RETRY_SECONDS)[call.attempts - 1] ?? null;
        const state = await writeResult(deps, workspaceId, call, answer, retry);
        if (answer.fault === null) run.called += 1;
        // No try was made for a message the agent had taken already.
        else if (!call.reached) run.failed += 1;
        if (call.send.kind === 'refused' && state === 'failed') run.told += 1;
        // `moved`: a failed call for a question of a pool, which the next pass gives to another
        // member (agent_wake_result).
        if (state === 'failed' || state === 'off' || state === 'moved') run.moved = true;
        if (state === 'due' && retry !== null) {
          run.againInMs = Math.min(run.againInMs ?? Number.POSITIVE_INFINITY, retry * 1000);
        }
      }),
    );
    if (options.signal?.aborted) break;
    if (calls.length < CALLS_AT_ONCE && !mine.skipped) break;
    mine.skipped = false;
    calls = await takeCalls(deps, workspaceId, { only: addressId });
  }
}

/**
 * Passes for these workspaces until nothing is left to do now. They begin one after another, as that is
 * database work alone, and all their calls are waited for together. A workspace where a turn ended unanswered
 * is decided again. `failed` gets no content.
 */
async function passes(
  deps: WakeDeps,
  workspaces: string[],
  options: WakeOptions,
  failed: (workspaceId: string, error: unknown) => void,
): Promise<WakeRun> {
  const run: WakeRun = { settled: 0, told: 0, called: 0, failed: 0, againInMs: null };
  for (let round = workspaces; round.length > 0 && !options.signal?.aborted; ) {
    const lanes: Promise<{ workspaceId: string; of: LaneRun } | null>[] = [];
    for (const workspaceId of round) {
      if (options.signal?.aborted) break;
      try {
        const pass = await beginWakes(deps, workspaceId, options);
        if (!pass) continue;
        run.settled += pass.settled;
        run.told += pass.told;
        if (pass.againInMs !== null) {
          run.againInMs = Math.min(run.againInMs ?? Number.POSITIVE_INFINITY, pass.againInMs);
        }
        for (const calls of pass.calls) {
          lanes.push(
            calls.then(
              (of) => ({ workspaceId, of }),
              (error: unknown) => {
                failed(workspaceId, error);
                return null;
              },
            ),
          );
        }
      } catch (error) {
        failed(workspaceId, error);
      }
    }
    const moved = new Set<string>();
    for (const ended of await Promise.all(lanes)) {
      if (!ended) continue;
      const { workspaceId, of } = ended;
      run.told += of.told;
      run.called += of.called;
      run.failed += of.failed;
      if (of.againInMs !== null) {
        run.againInMs = Math.min(run.againInMs ?? Number.POSITIVE_INFINITY, of.againInMs);
      }
      if (of.moved) moved.add(workspaceId);
    }
    round = [...moved];
  }
  return run;
}

/** One workspace until nothing is left to do now. It throws nothing that names content. */
export async function pumpWakes(
  deps: WakeDeps,
  workspaceId: string,
  options: WakeOptions = {},
): Promise<WakeRun> {
  let thrown: unknown;
  const run = await passes(deps, [workspaceId], options, (_, error) => {
    thrown ??= error;
  });
  if (thrown !== undefined) throw thrown;
  return run;
}

/**
 * Tells askers and owners. A notice that cannot be written never holds a call back: the next pass tries it
 * again.
 */
async function tell(
  deps: WorkerDeps,
  workspaceId: string,
  signal: AbortSignal | undefined,
): Promise<number> {
  let told = 0;
  for (const [who, one] of [
    ['askers', tellAskers],
    ['owners', tellOwners],
  ] as const) {
    try {
      told += await one(deps, workspaceId, signal);
    } catch (error) {
      log.error('Could not tell about a wake webhook', {
        workspaceId,
        who,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return told;
}

/**
 * The minute's run over every workspace with something to do. Their calls run side by side, and one that
 * fails is logged by id and does not stop the others.
 */
export async function tickWakes(
  deps: WakeDeps,
  options: WakeOptions = {},
): Promise<WakeRun & { workspaces: number; pruned: number }> {
  const workspaces = await wakeWorkspaces(deps);
  const total = await passes(deps, workspaces, options, (workspaceId, error) => {
    log.error('Could not look after the wake webhooks of a workspace', {
      workspaceId,
      name: error instanceof Error ? error.name : 'Error',
      code: pgErrorCode(error),
    });
  });
  const [gone] = await deps.db.execute<{ gone: number }>(
    sql`select agent_wakes_prune(5000) + agent_pool_prune(5000) as gone`,
  );
  return { ...total, workspaces: workspaces.length, pruned: gone?.gone ?? 0 };
}

type Call = {
  id: string;
  attempts: number;
  addressId: string;
  hookId: string | null;
  urlEnc: Buffer | null;
  keyEnc: Buffer | null;
  workspace: string;
  to: string;
  messageId: string | null;
  kind: MessageKind | null;
  ref: string | null;
  from: string | null;
  byPerson: boolean | null;
  textEnc: Buffer | null;
  /** The message is for the session the address has now. Null for no message. */
  here: boolean | null;
  /** That session may be handed the message, as the access rules are now. Null for no message. */
  mayHear: boolean | null;
  /** The message was handed out already: it has reached the agent. Null for no message. */
  reached: boolean | null;
  /** Who sent it, for the notice of one that is refused now. Null for a person's own words. */
  sender: { id: string; personId: string; jobId: string } | null;
};
/**
 * `refused`: the address may no longer be handed the message, so its sender is told. `nothing`: there is
 * nothing to send, as when the agent took the message already (`reached`).
 */
type Send =
  | { kind: 'request'; url: string; key: string; body: string }
  | { kind: 'refused' }
  | { kind: 'nothing' };
type Taken = Call & { send: Send };

/** The message of the wake row `k` was handed out: it has reached the agent. */
const REACHED = sql`exists (select 1 from agent_messages r
                             where r.workspace_id = k.workspace_id and r.id = k.message_id
                               and r.state = 'delivered')`;

/**
 * Takes due calls, each for LEASE_SECONDS, and reads what they send. `only` this address, `except` those
 * whose calls are out. Address, key and text are opened here and go only into the call. The ids are read into
 * an array first: with `in (select ... limit)` Postgres may run the subquery again per row and take more than
 * CALLS_AT_ONCE.
 *
 * Never for an address whose agent has no key that can take a message (agent_address_takes), or whose webhook
 * was given by somebody who could not give it now (agent_webhook_gives): the rows stay due.
 *
 * Each message is checked against the access rules as they are now, as the policy agent_messages_app
 * (421-agent-talks.sql) checks it when the agent takes it: what the own person's side sent is readable in any
 * state (for a team agent with a person, only what its own key sent), anything else only while the reader
 * behind the address holds every key of the message. One it may not be handed is `refused`: nothing of it is
 * opened or sent. A message for a session the address had before is not sent, and nobody is told.
 *
 * A message already `delivered` has reached the agent: no try is counted and nothing is opened. This is asked
 * before the access rules, as what the agent holds cannot be refused.
 *
 * The text is read only where the webhook has it on and was set by the person the fixed address answers for
 * now.
 */
async function takeCalls(
  deps: WorkerDeps,
  workspaceId: string,
  which: { only: string } | { except: string[] },
): Promise<Taken[]> {
  const of =
    'only' in which
      ? sql`and d.address_id = ${which.only}`
      : which.except.length > 0
        ? sql`and d.address_id <> all (${uuids(which.except)})`
        : sql``;
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    const calls = await tx.execute<Call>(sql`
      with taken as (
        update agent_wakes k
           set attempts = k.attempts + case when ${REACHED} then 0 else 1 end,
               called_at = case when ${REACHED} then k.called_at else now() end,
               next_at = now() + make_interval(secs => ${LEASE_SECONDS})
         where k.id = any (array(select d.id from agent_wakes d
                                  where d.workspace_id = app_workspace_id() and d.state = 'due'
                                    and d.next_at <= now() ${of}
                                    and agent_address_takes(d.address_id)
                                    and not exists (
                                      select 1 from agent_webhooks g
                                       where g.address_id = d.address_id
                                         and not agent_webhook_gives(g.set_by, g.address_id))
                                  order by d.next_at, d.id limit ${CALLS_AT_ONCE}
                                    for update skip locked))
        returning k.id, k.attempts, k.address_id, k.message_id)
      select t.id, t.attempts, a.id as "addressId", h.id as "hookId", h.url_enc as "urlEnc",
             h.key_enc as "keyEnc", w.slug as workspace, a.address as "to",
             m.id as "messageId", m.kind, coalesce(q.ref, m.ref) as ref, f.address as "from",
             m.by_person as "byPerson",
             case when h.send_text and h.set_by = s.person_id then m.text_enc end as "textEnc",
             m.to_id = s.id as here, m.state = 'delivered' as reached,
             ((m.from_person_id = s.person_id
               and (agent_session_reader(s.id) = s.person_id or f.principal_id = s.principal_id))
              or m.access_keys is null
              or m.access_keys <@ agent_person_keys(app_workspace_id(), agent_session_reader(s.id))
             ) as "mayHear",
             case when f.id is not null
                  then json_build_object('id', f.id, 'personId', m.from_person_id,
                                         'jobId', coalesce(f.job_id, f.root_id)) end as sender
        from taken t
        join agent_addresses a on a.id = t.address_id
        join workspaces w on w.id = a.workspace_id
        left join agent_sessions s on s.workspace_id = a.workspace_id and s.id = a.session_id
        left join agent_webhooks h on h.address_id = a.id and h.enabled
        left join agent_messages m on m.workspace_id = a.workspace_id and m.id = t.message_id
        left join agent_messages q on q.id = m.reply_to
        left join agent_sessions f on f.id = m.from_id
       order by t.id`);
    return Promise.all(
      calls.map(async (call): Promise<Taken> => {
        const { hookId, urlEnc, keyEnc, messageId, kind } = call;
        const unsent = (why: 'refused' | 'nothing'): Taken => ({
          ...call,
          textEnc: null,
          send: { kind: why },
        });
        if (call.reached) return unsent('nothing');
        if (!hookId || !urlEnc || !keyEnc || !messageId || !kind || call.here !== true) {
          return unsent('nothing');
        }
        if (call.mayHear !== true) return unsent('refused');
        const open = (column: string, rowId: string, bytes: Buffer) =>
          decryptField(tx, deps, workspaceId, column, rowId, bytes);
        const body: WakeBody = {
          event: 'message',
          workspace: call.workspace,
          to: call.to,
          id: messageId,
          kind,
          ref: call.ref,
          from: {
            address: call.from,
            kind: kind === 'notice' ? 'one-brain' : call.byPerson ? 'person' : 'agent',
          },
          ...(call.textEnc ? { text: await open(TEXT_COLUMN, messageId, call.textEnc) } : {}),
        };
        const url = await open(WEBHOOK_URL_COLUMN, hookId, urlEnc);
        const key = await open(WEBHOOK_KEY_COLUMN, hookId, keyEnc);
        return { ...call, send: { kind: 'request', url, key, body: JSON.stringify(body) } };
      }),
    );
  });
}

/**
 * One try. The address is checked again, and the call goes to the checked one. Null when the worker's stop
 * cut it or came first: then nothing is written.
 */
async function makeCall(
  call: Taken,
  deps: WorkerDeps,
  options: WakeOptions,
): Promise<WakeAnswer | null> {
  const { send } = call;
  // The message, the webhook or its key is not there any more, the address may not be handed the
  // message, or the agent took it already: nothing to send, and no next try.
  if (send.kind !== 'request') return { status: null, fault: 'gone' };
  const { url, key, body } = send;
  if (options.signal?.aborted) return null;
  try {
    const target = await wakeTarget(url, {
      allowPrivate: deps.env.AGENT_WEBHOOKS_ALLOW_PRIVATE,
      ...(options.resolve ? { resolve: options.resolve } : {}),
    });
    return await callWebhook(target, {
      key,
      body,
      id: call.id,
      timeoutMs: options.timeoutMs ?? CALL_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch {
    return { status: null, fault: 'address' };
  }
}

/**
 * Writes what came of a try. A call with nothing to send or whose message the agent took is not tried again.
 * A refused one tells the sender once, in the same transaction, what tellSender in allowed.ts writes.
 */
async function writeResult(
  deps: WorkerDeps,
  workspaceId: string,
  call: Taken,
  { status, fault }: WakeAnswer,
  retrySeconds: number | null,
): Promise<string | null> {
  const { id } = call;
  const retry = fault === 'gone' ? null : retrySeconds;
  const state = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    const [row] = await tx.execute<{ state: string | null }>(sql`
      select agent_wake_result(${id}::uuid, ${status}::integer, ${fault satisfies WakeFault | null}::text,
                               ${retry}::integer) as state`);
    if (call.send.kind === 'refused' && call.sender && call.messageId && row?.state === 'failed') {
      const text = refusal(call.to, 'covered');
      await writeNotice(tx, deps, workspaceId, call.sender, text, call.messageId);
    }
    return row?.state ?? null;
  });
  // Not for a message the agent had taken already: no call was made for it.
  if (fault !== null && !call.reached) {
    log.info('A wake webhook did not take a call', { workspaceId, wakeId: id, status, fault });
  }
  return state;
}

/** How long, in words: 120 minutes is 2 hours, 90 minutes is 90 minutes. */
const minutes = (count: number): string => {
  const [many, unit] = count % 60 === 0 ? [count / 60, 'hour'] : [count, 'minute'];
  return `${many} ${unit}${many === 1 ? '' : 's'}`;
};

/** What an asker reads when its question waits in line. `before`: how many questions come first. */
export function placeText(
  address: string,
  ref: string,
  before: number,
  taskMinutes: number,
): string {
  const those = before === 1 ? 'that one' : 'each of them';
  return `${address} takes one task at a time, and ${before} ${before === 1 ? 'question is' : 'questions are'} before your question ${ref}. It is called for yours once ${those} is answered, or ${minutes(taskMinutes)} after it began. You need not ask again.`;
}

/** What an asker reads when the agent could not be woken for its question. */
export function notWokenText(address: string, ref: string, off: boolean): string {
  const why = off ? 'its wake webhook is off' : 'its wake webhook did not take the call';
  return `${address} could not be woken for your question ${ref}: ${why}. The question waits there until ${address} next calls One Brain, which may be never. Tell your user if you need the answer.`;
}

/** What an agent of the owner reads when a webhook switched itself off. */
export function switchedOffText(address: string): string {
  return `Tell your user: the wake webhook of ${address} failed every call for a day, so One Brain switched it off. Messages to ${address} wait until it next calls. Once the address answers again, it is switched on where it was set (onebrain admin agents webhook set).`;
}

/** A row whose asker has something to hear, with its place in the order they are told in. */
type ToTell = { id: string; createdAt: string };

/**
 * Tells everybody who has something to hear, a page at a time until one is short. Each page begins behind the
 * last row of the one before, so a run ends even when a row is locked or keeps its `tell`. A stop reads no
 * further page: the next worker tells the rest.
 */
async function tellAskers(
  deps: WorkerDeps,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<number> {
  let told = 0;
  let after: ToTell | undefined;
  do {
    const page = await tellPage(deps, workspaceId, after);
    told += page.told;
    after = page.last;
  } while (after && !signal?.aborted);
  return told;
}

/**
 * One page of askers, oldest first, each told once in a transaction of its own with its row locked. Nobody is
 * told who has ended, is a person, or whose question was answered or taken meanwhile ("could not be woken"
 * would be false). `after`: the last row of the page before. `last`: of this one, when it was full. The time
 * goes there and back as text to keep its precision.
 */
async function tellPage(
  deps: WorkerDeps,
  workspaceId: string,
  after: ToTell | undefined,
): Promise<{ told: number; last: ToTell | undefined }> {
  const behind = after
    ? sql`and (k.created_at, k.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
    : sql``;
  const due = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<ToTell>(sql`
      select k.id, k.created_at::text as "createdAt" from agent_wakes k
       where k.workspace_id = app_workspace_id() and k.tell is not null ${behind}
       order by k.created_at, k.id limit ${TOLD_AT_ONCE}`),
  );
  let told = 0;
  for (const { id } of due) {
    told += await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      const [wake] = await tx.execute<{
        tell: 'place' | 'failed';
        place: number | null;
        why: string | null;
        messageId: string | null;
        address: string;
        taskMinutes: number | null;
      }>(sql`
        select k.tell, k.place, k.closed_why as why, k.message_id as "messageId", a.address,
               (select h.task_minutes from agent_webhooks h
                 where h.address_id = a.id) as "taskMinutes"
          from agent_wakes k join agent_addresses a on a.id = k.address_id
         where k.id = ${id} and k.tell is not null
           for update of k skip locked`);
      // Another worker has it.
      if (!wake) return 0;
      const [asked] = await tx.execute<{
        id: string;
        ref: string;
        askerId: string;
        personId: string;
        jobId: string;
      }>(sql`
        select q.id, q.ref, f.id as "askerId", f.person_id as "personId",
               coalesce(f.job_id, f.root_id) as "jobId"
          from agent_messages q
          join agent_sessions f on f.id = q.from_id
          join agent_sessions fr on fr.id = f.root_id
         where q.workspace_id = app_workspace_id() and q.id = ${wake.messageId}
           and q.kind = 'question' and q.answered_at is null and q.state <> 'delivered'
           and ${live(sql`f`, sql`fr`)}`);
      if (asked) {
        const to = { id: asked.askerId, personId: asked.personId, jobId: asked.jobId };
        if (wake.tell === 'place') {
          const before = (wake.place ?? 2) - 1;
          const text = placeText(wake.address, asked.ref, before, wake.taskMinutes ?? 120);
          await writeNotice(tx, deps, workspaceId, to, text, null);
        } else {
          const text = notWokenText(wake.address, asked.ref, wake.why === 'off');
          await writeNotice(tx, deps, workspaceId, to, text, asked.id);
        }
      }
      await tx.execute(sql`update agent_wakes set tell = null where id = ${id}`);
      return asked ? 1 : 0;
    });
  }
  return { told, last: due.length < TOLD_AT_ONCE ? undefined : due.at(-1) };
}

/**
 * Tells the owner of a webhook that switched itself off through their agent that was seen last and still
 * runs, the only way to a person here. With none running it waits.
 */
async function tellOwners(deps: WorkerDeps, workspaceId: string): Promise<number> {
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    const off = await tx.execute<{
      id: string;
      address: string;
      toId: string;
      personId: string;
      jobId: string;
    }>(sql`
      select h.id, a.address, s.id as "toId", s.person_id as "personId",
             coalesce(s.job_id, s.root_id) as "jobId"
        from agent_webhooks h
        join agent_addresses a on a.id = h.address_id
        -- The session behind the address has the person who answers for it: an agent's owner, or
        -- the person themselves. The worker reads no principals.
        join agent_sessions fs on fs.id = a.session_id
        cross join lateral (
          select s.id, s.person_id, s.job_id, s.root_id from agent_sessions s
           where s.workspace_id = h.workspace_id and s.id = s.root_id and not s.fixed
             and s.person_id = fs.person_id and ${live(sql`s`, sql`s`)}
           order by s.seen_at desc limit 1) s
       where h.workspace_id = app_workspace_id() and h.off_why = 'failed' and h.owner_told_at is null
         for update of h skip locked`);
    for (const hook of off) {
      const to = { id: hook.toId, personId: hook.personId, jobId: hook.jobId };
      await writeNotice(tx, deps, workspaceId, to, switchedOffText(hook.address), null);
      await tx.execute(sql`update agent_webhooks set owner_told_at = now() where id = ${hook.id}`);
    }
    return off.length;
  });
}
