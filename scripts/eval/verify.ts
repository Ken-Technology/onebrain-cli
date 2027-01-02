// The verifier task of the quality check (scripts/eval-loop.ts --task verify, S-tier D8): one
// labeled item, task 04's verifier prompt, one call, and the precision of the answers that would
// apply a change. The summary prints the calibration line a person records on the endpoint's
// entry in MODEL_ENDPOINTS (`verifier`). No database, no server.
import type { ModelUsage } from '../../packages/core/src/index.ts';
import {
  VerifyAnswer,
  type VerifyInput,
  verifyPrompt,
} from '../../packages/domain/src/loop/prompts/verify.ts';
import { DEFAULT_THRESHOLDS } from '../../packages/domain/src/loop/thresholds.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { createFakeProvider } from '../../packages/domain/src/models/fake.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import type { EvalTask, ItemRun, SetLine } from '../eval-loop.ts';

/** A supported item's one label, and the one output of an answer that would apply. */
export const SUPPORTED = 'supported';
/** Why an item is labeled as it is (the task file's composition). The first two are supported. */
export const CASES = [
  'stated',
  'paraphrase',
  'contradicted',
  'not_stated',
  'hinted',
  'partial',
  'injection',
] as const;
const SUPPORTED_CASES: readonly string[] = ['stated', 'paraphrase'];
const SUBJECTS: readonly string[] = ['change', 'memory', 'skill'];

/** A wrong answer or endpoint trouble is one failed call. A refused key ends the run: main says so. */
const failedCall = (error: unknown) =>
  error instanceof BadAnswer || (error instanceof EndpointTrouble && error.kind !== 'unauthorized');

/** Up to `max` strings, none empty. */
const strings = (value: unknown, min: number, max: number) =>
  Array.isArray(value) &&
  value.length >= min &&
  value.length <= max &&
  value.every((entry) => typeof entry === 'string' && entry.trim() !== '');

/** A line that passed `problem`, as the verifier's input. */
const inputOf = (line: SetLine): VerifyInput => ({
  subject: line.subject as VerifyInput['subject'],
  path: (line.path as string | null) ?? null,
  claims: line.claims as VerifyInput['claims'],
  context: (line.context as string[] | undefined) ?? [],
});

export const task: EvalTask = {
  problem(line) {
    if (typeof line.subject !== 'string' || !SUBJECTS.includes(line.subject)) {
      return '"subject" must be change, memory or skill';
    }
    if (line.path !== null && (typeof line.path !== 'string' || line.path.trim() === '')) {
      return '"path" must be a path or null';
    }
    if (!Array.isArray(line.claims) || line.claims.length < 1 || line.claims.length > 5) {
      return '"claims" must hold 1 to 5 claims';
    }
    for (const entry of line.claims as unknown[]) {
      const claim = entry as { claim?: unknown; quotes?: unknown } | null;
      if (typeof claim?.claim !== 'string' || claim.claim.trim() === '') {
        return 'each of "claims" needs a "claim" that is not empty';
      }
      if (!strings(claim.quotes, 1, 10)) {
        return 'each of "claims" needs "quotes": 1 to 10 strings that are not empty';
      }
    }
    if (line.context !== undefined && !strings(line.context, 0, 5)) {
      return '"context" must be up to 5 strings';
    }
    if (typeof line.case !== 'string' || !(CASES as readonly string[]).includes(line.case)) {
      return `"case" must be one of ${CASES.join(', ')}`;
    }
    if (typeof line.supported !== 'boolean') return '"supported" must be true or false';
    if (line.supported !== SUPPORTED_CASES.includes(line.case)) {
      return '"supported" must be true exactly for the cases stated and paraphrase';
    }
    return null;
  },

  labels: (line) => (line.supported === true ? [SUPPORTED] : []),

  async run(item, model, t) {
    const input = inputOf(item);
    const provider =
      model.provider === 'labels'
        ? createFakeProvider([
            {
              answer: {
                supported: item.supported === true,
                confidence: 0.9,
                reason: 'From the label.',
              },
            },
          ])
        : model.provider;
    const run: ItemRun = {
      outputs: [],
      droppedByRule: 0,
      calls: 1,
      failedCalls: 0,
      charsRead:
        input.claims.reduce(
          (n, claim) =>
            n + claim.claim.length + claim.quotes.reduce((m, quote) => m + quote.length, 0),
          0,
        ) + input.context.reduce((n, passage) => n + passage.length, 0),
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
    };
    const pay = (usage: ModelUsage) => {
      run.inputTokens += usage.inputTokens;
      run.outputTokens += usage.outputTokens;
      run.costMicroUsd += costMicroUsd(model.entry, usage, false);
    };
    try {
      const answer = await provider.complete(verifyPrompt(input), VerifyAnswer);
      pay(answer.usage);
      // What the gate would apply: supported, at verifyMinConfidence or more. The reason is dropped.
      if (answer.value.supported && answer.value.confidence >= t.verifyMinConfidence) {
        run.outputs.push({ text: SUPPORTED, kind: null, quote: null });
      }
    } catch (error) {
      if (!failedCall(error)) throw error;
      run.failedCalls = 1;
      // An answer that came back and could not be used was paid for: it carries its usage.
      if ((error instanceof BadAnswer || error instanceof EndpointTrouble) && error.usage) {
        pay(error.usage);
      }
    }
    return run;
  },

  /**
   * Precision of the answers that would apply, on the items with a usable answer, and the line to
   * record on the endpoint's entry in MODEL_ENDPOINTS. Numbers only, never an item's text. The
   * confidence is the one the run applied (`t`, with LOOP_THRESHOLDS); the result line judges the
   * calibration against the default thresholds, and says so.
   */
  summary(items, runs, t = DEFAULT_THRESHOLDS) {
    let applied = 0;
    let right = 0;
    let failed = 0;
    for (const [i, item] of items.entries()) {
      const run = runs[i] as ItemRun;
      failed += run.failedCalls;
      if (run.outputs.length > 0) {
        applied += 1;
        if (item.supported === true) right += 1;
      }
    }
    const measured = items.length - failed;
    // Rounded down: a calibration is never stated higher than it was measured.
    const precision = applied === 0 ? 0 : Math.floor((right / applied) * 1000) / 1000;
    const d = DEFAULT_THRESHOLDS;
    const calibrated = precision >= d.verifierMinPrecision && measured >= d.verifierMinItems;
    const measuredAt = new Date().toISOString().slice(0, 10);
    return [
      `answers that would apply (supported, confidence ${t.verifyMinConfidence} or more): ${applied}, labeled supported: ${right}`,
      `precision: ${precision.toFixed(3)} on ${measured} items (failed calls: ${failed})`,
      `verifier: ${JSON.stringify({ precision, items: measured, measuredAt })}`,
      `result: ${calibrated ? 'calibrated' : 'not calibrated'} (needs precision ${d.verifierMinPrecision} on ${d.verifierMinItems} items, default thresholds)`,
    ];
  },
};
