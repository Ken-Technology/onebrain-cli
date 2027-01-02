import { log, type ModelAnswer, type ModelRequest, type ModelUsage } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { type LoopState, loadLoopState } from '../loop/guard.ts';
import type { CallMeta, LoopDeps } from '../types.ts';
import { assertUnderCap, settleCap } from './cap.ts';
import {
  endpointWithoutKey,
  pickEndpoint,
  pickQuick,
  quickName,
  reportOutcome,
  statesFor,
} from './chain.ts';
import { BadAnswer, EndpointTrouble, LoopWait } from './errors.ts';
import { logTrouble } from './trouble-log.ts';
import { recordUsage, type UsageRow } from './usage.ts';

export type ModelCall<T> = {
  workspaceId: string;
  jobKind: UsageRow['jobKind'];
  charsRead: number; // the length of the source text or file the call was given
  request: ModelRequest;
  schema: z.ZodType<T>;
  /** Which of the entries its kind may go to (statesFor); left out, the first. */
  endpoint?: string | null;
  /**
   * What assertCanCall answered for this one call, when the caller ran it before reading what the call
   * sends (so a job that has to wait decrypts nothing). The call then checks the loop and the endpoint
   * again, not the cap. Never one check for two calls.
   */
  checked?: LoopState;
  /**
   * False when `checked` was answered just now with nothing read since (verify/call.ts): the call
   * checks nothing again and reads only the workspace's own key, when it saved one.
   */
  recheck?: boolean;
  /**
   * The quick look before the models that decide (access-rules/quick.ts), on a model of its own
   * (pickQuick), counted as any call. Its trouble pauses nothing and rests that model for quick looks
   * alone, as the caller goes on without it.
   */
  quick?: true;
};

/**
 * Says in loop_settings that this workspace's loop waits for an endpoint, in its own short
 * transaction. Not for the endpoint of the access rules alone (`apart`): the pause slows the whole
 * loop to one try a tick, and the loop's own endpoint may be fine.
 */
async function pauseForEndpoint(deps: LoopDeps, state: LoopState): Promise<void> {
  const { workspaceId, endpoint, apart } = state;
  if (apart) {
    log.warn('The access rules wait for their endpoint', { workspaceId, endpoint });
    return;
  }
  await withLoop(deps.db, workspaceId, (tx) =>
    tx.execute(sql`update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now(),
        updated_at = now()
      where workspace_id = ${workspaceId} and paused_reason is distinct from 'endpoint'`),
  );
}

/**
 * The cheap checks before a call reaches a model, with nothing decrypted, in this order: the loop is
 * on (else LoopWait('no_endpoint')), the month is under the cap (LoopWait('cap')), and an endpoint
 * with a key is there (LoopWait('no_endpoint'), and the pause is written). A job runs this before it
 * reads a source. Returns the state it read, without the workspace's key.
 *
 * `cap: false` skips the cap, for a caller that checked it already (ModelCall.checked). `state` is
 * one the job read just before with `room`, so it reads its state once. `jobKind` is for a kind with
 * endpoints of its own (statesFor): all must be there, and the first one's state is returned.
 */
export async function assertCanCall(
  deps: LoopDeps,
  workspaceId: string,
  options: { cap?: boolean; state?: LoopState; jobKind?: UsageRow['jobKind'] } = {},
): Promise<LoopState> {
  const cap = options.cap !== false;
  const read = options.state ?? (await loadLoopState(deps, workspaceId, { room: cap }));
  // Switched off, or its key revoked, since the job started. Nothing to write: the loop is off.
  if (!read) throw new LoopWait('no_endpoint');
  // The room is spent here, once: the state goes on without it.
  const { room, ...loop } = read;
  const states = statesFor(deps, loop, options.jobKind);
  if (cap) {
    if (room) await settleCap(deps, workspaceId, room);
    else await assertUnderCap(deps, workspaceId);
  }
  const { jobKind } = options;
  const missing = states.find((state) => !endpointWithoutKey(deps, state, { jobKind }));
  if (missing) {
    await pauseForEndpoint(deps, missing);
    throw new LoopWait('no_endpoint');
  }
  return states[0];
}

/**
 * The bookkeeping after a call that may be paid for: the usage row and, on a 200 from the loop's
 * endpoint (`answered`), lifting the pause. An answer of the access rules' own endpoint (`apart`)
 * lifts nothing, and neither does a timeout. Best effort: the call is paid for whatever happens here,
 * so a failure is logged by name and the answer still used. Dropping it would pay for the same call
 * again when the job reruns, and count neither.
 */
async function settleCall(
  deps: LoopDeps,
  call: Pick<ModelCall<unknown>, 'workspaceId' | 'jobKind' | 'charsRead'>,
  row: { endpoint: string; model: string; usage: ModelUsage },
  answered = true,
): Promise<void> {
  try {
    await withLoop(deps.db, call.workspaceId, async (tx) => {
      await recordUsage(tx, deps, {
        workspaceId: call.workspaceId,
        jobKind: call.jobKind,
        endpoint: row.endpoint,
        model: row.model,
        charsRead: call.charsRead,
        usage: row.usage,
        batch: false,
      });
      if (!answered) return;
      await tx.execute(sql`update loop_settings set paused_reason = null, updated_at = now()
        where workspace_id = ${call.workspaceId} and paused_reason = 'endpoint'`);
    });
  } catch (error) {
    log.warn('A model call was made and could not be recorded', {
      workspaceId: call.workspaceId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

/** Whether a call with this state goes with the workspace's own key, and the state holds none yet. */
const needsKey = (state: LoopState) =>
  state.hasWorkspaceKey && state.endpoint !== null && state.workspaceKey === null;

/**
 * The state a call goes with, and the workspace's own key when it needs one. Without `checked`:
 * assertCanCall, then the key, so a waiting call decrypts nothing. With `checked`: state and key in
 * one read when the caller's state says there is a key. With `recheck` false: only the key. A state
 * read without the key that turns out to need one (saved meanwhile) is read once more with it.
 */
async function callState<T>(deps: LoopDeps, call: ModelCall<T>): Promise<LoopState> {
  const { workspaceId, jobKind, checked } = call;
  let state: LoopState | null;
  if (!checked) state = await assertCanCall(deps, workspaceId, { jobKind });
  else if (call.recheck === false) state = checked;
  else state = await loadLoopState(deps, workspaceId, { withKey: needsKey(checked) });
  if (state && needsKey(state)) state = await loadLoopState(deps, workspaceId, { withKey: true });
  if (!state) throw new LoopWait('no_endpoint');
  const states = statesFor(deps, state, jobKind);
  return states.find(({ endpoint }) => endpoint === call.endpoint) ?? states[0];
}

/**
 * One direct model call for a workspace, the only way loop code calls a model. In order:
 * 1. assertCanCall: loop state, cap, and an endpoint with a key; nothing decrypted. With
 *    `call.checked` the cap is not checked again; with `call.recheck` false nothing is (callState).
 * 2. The workspace's own key, decrypted here and nowhere else, only when it chose an endpoint and
 *    saved one. pickEndpoint (chain.ts) with that key and the call's kind; none is the pause and
 *    LoopWait('no_endpoint').
 * 3. provider.complete, with no transaction open (it may take a minute). It checks the answer against
 *    `schema`.
 * 4. reportOutcome, then settleCall: the usage row and the lifted pause.
 *
 * EndpointTrouble is logged by kind, status and limits, becomes LoopWait('endpoint', kind) after
 * reportOutcome(..., false), which also hears how long a 429 asks to wait, and writes the pause. One
 * that carries usage (a timeout, a 504 or 408: maybe billed) gets its usage row first and waits as a
 * timeout. BadAnswer is thrown as it is, never as endpoint trouble. One with usage came back 200: it
 * is counted and lifts the pause, or the cap could not see it. One without (400, 413) writes nothing:
 * a gateway answering 400 for its own trouble would otherwise lift the pause mid-outage. A caller
 * that catches LoopWait leaves its row as is: no failure, no retry spent. Nothing here logs, stores
 * or throws prompt or answer text.
 *
 * Calls of one workspace run at once under LOOP_CONCURRENCY. The cap is checked once before a call
 * and counted after it, so the spend can pass it by at most the calls in flight (the queues' readers,
 * 2 x LOOP_CONCURRENCY + 1, each job one call at a time).
 */
export async function callModelWithMeta<T>(
  deps: LoopDeps,
  call: ModelCall<T>,
): Promise<{ value: T; meta: CallMeta }> {
  const state = await callState(deps, call);
  const { quick } = call;
  const picked = quick
    ? pickQuick(deps, state)
    : pickEndpoint(deps, state, { jobKind: call.jobKind });
  if (!picked) {
    if (!quick) await pauseForEndpoint(deps, state);
    throw new LoopWait('no_endpoint');
  }
  const { endpoint, key } = picked;
  const countedAs = quick ? quickName(endpoint.name) : endpoint.name;
  const lifts = !quick && !state.apart;
  let answer: ModelAnswer<T>;
  // With LOOP_CONCURRENCY above 1, when the call went out: reportOutcome then counts a failure
  // only for a call that went out after the latest counted one, so calls that fail together count
  // once (chain.ts). With 1 every failure counts, as before the setting. Quick looks always go out
  // several at once.
  const startedAt = quick || deps.env.LOOP_CONCURRENCY > 1 ? new Date() : null;
  try {
    answer = await deps.provider(endpoint, key).complete(call.request, call.schema);
  } catch (error) {
    if ((error instanceof BadAnswer || error instanceof EndpointTrouble) && error.usage) {
      const row = { endpoint: endpoint.name, model: endpoint.model, usage: error.usage };
      await settleCall(deps, call, row, error instanceof BadAnswer && lifts);
    }
    if (!(error instanceof EndpointTrouble)) throw error;
    logTrouble(call, countedAs, error);
    const failedAt = new Date();
    const retryAfterMs =
      error.kind === 'rate_limited' ? (error.limits?.retryAfterMs ?? 0) : undefined;
    reportOutcome(
      countedAs,
      call.workspaceId,
      false,
      failedAt,
      startedAt ?? failedAt,
      retryAfterMs,
    );
    if (!quick) await pauseForEndpoint(deps, state);
    // Trouble with usage was billed because it ran out of time, whatever its kind, so it waits as a
    // timeout: the call billed that way is the one that may retire its row (loop/extract.ts
    // waitForEndpoint). Decided from the usage, so the two cannot part.
    throw new LoopWait('endpoint', error.usage ? 'timeout' : error.kind);
  }
  reportOutcome(countedAs, call.workspaceId, true);
  const meta: CallMeta = {
    endpoint: endpoint.name,
    model: answer.model,
    usage: answer.usage,
    batch: false,
  };
  await settleCall(deps, call, meta, lifts);
  return { value: answer.value, meta };
}

/**
 * callModelWithMeta without the meta. The direct path of a batched kind (runExtraction, runDraft)
 * uses callModelWithMeta instead, because its apply function takes the CallMeta.
 */
export async function callModel<T>(deps: LoopDeps, call: ModelCall<T>): Promise<T> {
  return (await callModelWithMeta(deps, call)).value;
}
