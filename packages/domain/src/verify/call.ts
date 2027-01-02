import { type LoopState, loadLoopState } from '../loop/guard.ts';
import { VerifyAnswer, type VerifyInput, verifyPrompt } from '../loop/prompts/verify.ts';
import { assertCanCall, callModelWithMeta } from '../models/call.ts';
import { BadAnswer, LoopWait } from '../models/errors.ts';
import type { LoopDeps } from '../types.ts';
import { isCalibrated, verifierEndpoint } from './calibration.ts';

/** What one verifier call came to. wait: no call was made, or its endpoint was not the calibrated one. */
export type Verdict =
  | { outcome: 'answered'; supported: boolean; confidence: number; endpoint: string }
  | { outcome: 'wait'; reason: 'uncalibrated' | 'cap' | 'endpoint' }
  | { outcome: 'bad_answer' };
export type VerifierWait = Extract<Verdict, { outcome: 'wait' }>;

const waitOf = (error: LoopWait): VerifierWait => ({
  outcome: 'wait',
  reason: error.reason === 'cap' ? 'cap' : 'endpoint',
});

/** A verifier call may go: the state assertCanCall read for it (ModelCall.checked). */
export type VerifierGo = { outcome: 'go'; state: LoopState };

/**
 * Why a verifier call of this workspace would wait now, or what it may go with. In order: the loop
 * off (endpoint), the endpoint the call would go to without a calibration (uncalibrated), then
 * assertCanCall: the month at the cap (cap), no endpoint with a key (endpoint, and the pause is
 * written). Calls no model and decrypts nothing, so a job checks it before it reads or embeds.
 * `cap: false` for a call whose cap its caller checked already: the rest is checked again.
 * The state and the cap are one read (loadLoopState with `room`), or `state` when the job read it
 * just now with `room` (verifyMemory), so the check reads nothing again (DEV-17157).
 */
export async function verifierCheck(
  deps: LoopDeps,
  workspaceId: string,
  options: { cap?: boolean; state?: LoopState } = {},
): Promise<VerifierWait | VerifierGo> {
  const cap = options.cap !== false;
  const state = options.state ?? (await loadLoopState(deps, workspaceId, { room: cap }));
  // The loop is off here: nothing calls a model. The settle job reads the state while off
  // (deps.whileOff), so there no state is a loop never switched on, whose cap was never set: no
  // cap is a cap of 0 (overCap), so it waits as capped. Rarely, a saved endpoint since taken off
  // the server's list: it waits the same.
  if (!state) return { outcome: 'wait', reason: deps.whileOff ? 'cap' : 'endpoint' };
  // No calibration, or one below the bar (isCalibrated): the change waits deferred.
  const endpoint = verifierEndpoint(deps, state);
  if (endpoint && !(await isCalibrated(deps, endpoint.name))) {
    return { outcome: 'wait', reason: 'uncalibrated' };
  }
  try {
    return { outcome: 'go', state: await assertCanCall(deps, workspaceId, { cap, state }) };
  } catch (error) {
    if (error instanceof LoopWait) return waitOf(error);
    throw error;
  }
}

/**
 * One metered verifier call (jobKind 'verify'), outside any transaction. Never throws LoopWait or
 * BadAnswer: a caller turns the verdict into a row's state. It waits without calling when
 * verifierCheck says so, and as `uncalibrated` also when the endpoint that answered has no
 * calibration (the chain may move between the check and the call). The model's `reason` is checked
 * by the schema and dropped here: it is model text about customer content. `checked` is what the
 * caller's own verifierCheck answered for this call, before it read what the call sends: the cap
 * is then not checked again, one cap check per call (DEV-16060).
 */
export async function verify(
  deps: LoopDeps,
  workspaceId: string,
  input: VerifyInput,
  charsRead: number,
  checked?: VerifierGo,
): Promise<Verdict> {
  const check = await verifierCheck(deps, workspaceId, { cap: !checked });
  if (check.outcome === 'wait') return check;
  // The endpoint may still close between the check and the call: callModelWithMeta picks it again
  // and throws LoopWait. The cap was checked above, or by the caller. The state was read just now,
  // and nothing since: the call reads it no second time (recheck: false), only the workspace's key.
  try {
    const { value, meta } = await callModelWithMeta(deps, {
      workspaceId,
      jobKind: 'verify',
      charsRead,
      request: verifyPrompt(input),
      schema: VerifyAnswer,
      checked: check.state,
      recheck: false,
    });
    if (!(await isCalibrated(deps, meta.endpoint))) {
      return { outcome: 'wait', reason: 'uncalibrated' };
    }
    return {
      outcome: 'answered',
      supported: value.supported,
      confidence: value.confidence,
      endpoint: meta.endpoint,
    };
  } catch (error) {
    if (error instanceof LoopWait) return waitOf(error);
    if (error instanceof BadAnswer) return { outcome: 'bad_answer' };
    throw error;
  }
}
