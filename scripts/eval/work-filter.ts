// The work filter task of the quality check (scripts/eval-loop.ts --task work-filter): the question
// the desktop app's local model answers before anything captured leaves the Mac. Every step is the
// app's: the redaction, the first window of the window cutter, the prompt and the answer's schema.
// No database, no server. A failed call keeps the item, as the app does: holding back work is the
// worse error.
import type { ModelRequest, ModelUsage } from '../../packages/core/src/index.ts';
import {
  WorkFilterAnswer,
  type WorkFilterKind,
  workFilterPrompt,
} from '../../packages/domain/src/loop/prompts/work-filter.ts';
import { cutWindows } from '../../packages/domain/src/loop/windows.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { createFakeProvider } from '../../packages/domain/src/models/fake.ts';
import { requestSchema } from '../../packages/domain/src/models/parse.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import { redact } from '../../packages/domain/src/redaction/index.ts';
import type { EvalTask, ItemRun } from '../eval-loop.ts';

/** A work item's one label, and the one output of an item the filter keeps. */
export const KEPT = 'work';
/** The answer is one boolean and one sentence. */
export const MAX_ANSWER_TOKENS = 200;
/** The pass marks, in tenths: 9 of 10 work items kept, 7 of 10 other items held back, rounded up. */
export const PASS_TENTHS = { workKept: 9, otherHeld: 7 } as const;

const markOf = (count: number, tenths: number) => Math.ceil((count * tenths) / 10);

/** A wrong answer or endpoint trouble is one failed call. A refused key ends the run: main says so. */
const failedCall = (error: unknown) =>
  error instanceof BadAnswer || (error instanceof EndpointTrouble && error.kind !== 'unauthorized');

export const task: EvalTask = {
  problem(line) {
    if (line.kind !== 'session' && line.kind !== 'upload') {
      return '"kind" must be session or upload';
    }
    if (typeof line.text !== 'string' || line.text.trim() === '') {
      return '"text" must be a string that is not empty';
    }
    if (typeof line.work !== 'boolean') return '"work" must be true or false';
    return null;
  },

  labels: (line) => (line.work === true ? [KEPT] : []),

  async run(item, model, t) {
    const kind = item.kind as WorkFilterKind;
    // What the app reads: the item redacted on the Mac, then its first window.
    const head = cutWindows({ kind, text: redact(String(item.text)).text }, t)[0] ?? '';
    const provider =
      model.provider === 'labels'
        ? createFakeProvider([{ answer: { work: item.work === true, reason: 'From the label.' } }])
        : model.provider;
    const { system, user } = workFilterPrompt(kind, head);
    const request: ModelRequest = {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: MAX_ANSWER_TOKENS,
      ...requestSchema('work_filter_answer', WorkFilterAnswer),
    };
    const run: ItemRun = {
      outputs: [],
      droppedByRule: 0,
      calls: 1,
      failedCalls: 0,
      charsRead: head.length,
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
    };
    const pay = (usage: ModelUsage) => {
      run.inputTokens += usage.inputTokens;
      run.outputTokens += usage.outputTokens;
      run.costMicroUsd += costMicroUsd(model.entry, usage, false);
    };
    let work = true;
    try {
      const answer = await provider.complete(request, WorkFilterAnswer);
      pay(answer.usage);
      work = answer.value.work;
    } catch (error) {
      if (!failedCall(error)) throw error;
      run.failedCalls = 1;
      // An answer that came back and could not be used was paid for: it carries its usage.
      if ((error instanceof BadAnswer || error instanceof EndpointTrouble) && error.usage) {
        pay(error.usage);
      }
      // No answer: the app keeps the item, so the run counts it as kept.
    }
    if (work) run.outputs.push({ text: KEPT, kind: null, quote: null });
    return run;
  },

  /** Work kept and others held back against the pass marks. Numbers only, never an item's text. */
  summary(items, runs) {
    let work = 0;
    let kept = 0;
    let other = 0;
    let held = 0;
    let failed = 0;
    for (const [i, item] of items.entries()) {
      const run = runs[i] as ItemRun;
      const keptIt = run.outputs.length > 0;
      failed += run.failedCalls;
      if (item.work === true) {
        work += 1;
        if (keptIt) kept += 1;
      } else {
        other += 1;
        if (!keptIt) held += 1;
      }
    }
    const workMark = markOf(work, PASS_TENTHS.workKept);
    const otherMark = markOf(other, PASS_TENTHS.otherHeld);
    return [
      `work items kept: ${kept} of ${work} (pass mark ${workMark})`,
      `other items held back: ${held} of ${other} (pass mark ${otherMark})`,
      `failed calls, counted as kept: ${failed}`,
      `result: ${kept >= workMark && held >= otherMark ? 'pass' : 'fail'}`,
    ];
  },
};
