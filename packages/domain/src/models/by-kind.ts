import type { Env } from '@onebrain/core';
import type { UsageRow } from './usage.ts';

type JobKind = UsageRow['jobKind'];

/**
 * MODEL_BY_KIND: the entry of MODEL_ENDPOINTS that the calls of a job kind try first, as
 * JSON of job kind to entry name: {"dream":"melious-small","merge":"melious-small"}. For a
 * workspace on the server's default chain only (pickEndpoint, chain.ts): the kind's entry goes in
 * front of MODEL_DEFAULT for that kind's calls, so while it rests they go to the chain as before.
 * A workspace that chose its own entry keeps it for every kind. A kind the setting does not name
 * goes through MODEL_DEFAULT, and so does every kind while the setting is unset. Batch mode asks the
 * same way: whether a kind batches, and where its batch goes, is its own entry's (usesBatch,
 * loop/batches.ts).
 *
 * Why: the kinds differ in how small a model does them well (DEV-35567 measured a model at a third
 * of the price that holds for the dream pass and loses half of what extract finds), and one chain
 * for all of them pays the dearest kind's model on every call. Measure a kind on a model before
 * naming it here.
 *
 * Not for `access`: which rules cover a memory decides who may read it, and that check has its own
 * setting with its own rule for a model that is down (MODEL_ACCESS_RULES, statesFor).
 *
 * `verify` needs more than its name here. A verdict is applied only through an entry with a
 * calibration as a verifier (verify/calibration.ts). The worker measures the entry named for
 * `verify` as it measures the chain's (verifierEndpoint asks with the kind); until it has, or while
 * the entry is under the bar, every change waits deferred as `uncalibrated`.
 *
 * Checked at start (loadEnv): a kind that does not exist, or a name that is not on the server's
 * list, stops it. An entry with no server key is passed over at call time, as MODEL_DEFAULT passes
 * over one.
 */
export function entryForKind(
  env: Pick<Env, 'MODEL_BY_KIND'>,
  jobKind: JobKind | undefined,
): string | undefined {
  if (!jobKind || jobKind === 'access') return undefined;
  return env.MODEL_BY_KIND[jobKind];
}
