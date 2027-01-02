// The extract task of the quality check (scripts/eval-loop.ts --task extract). Every step is the
// worker's own code, run with no database: the redaction capture applies, the window cutter, the
// prompt, the provider, and the drop rules and storable that applyExtraction applies. Only the
// request's frame is written here, as prepareExtraction writes it.
import type { ModelRequest, ModelUsage } from '../../packages/core/src/index.ts';
import {
  MIN_QUOTE_CHARS,
  READER_PREFIX,
  screenItems,
} from '../../packages/domain/src/loop/extract.ts';
import {
  ExtractAnswer,
  ExtractReply,
  extractPrompt,
} from '../../packages/domain/src/loop/prompts/extract.ts';
import type { Thresholds } from '../../packages/domain/src/loop/thresholds.ts';
import { cutWindows } from '../../packages/domain/src/loop/windows.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { createFakeProvider, type FakeStep } from '../../packages/domain/src/models/fake.ts';
import { requestSchema } from '../../packages/domain/src/models/parse.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import { redact } from '../../packages/domain/src/redaction/index.ts';
import { type EvalTask, type ItemRun, words } from '../eval-loop.ts';

type Fact = { text: string; quote: string; kind: 'fact' };

/** A label is one statement, at most as long as a memory the loop keeps (itemTextMax). */
const LABEL_MAX = 500;

/**
 * The fake's answers for one item, one step per window: each label once, in the window holding the
 * line that shares the most words with it, quoted from that line without what the reader wrote
 * before it (READER_PREFIX), so the worker's rules keep it. A line shorter than MIN_QUOTE_CHARS
 * once that is gone is never the quote: the quote rule would drop it.
 */
export function labelSteps(
  labels: string[],
  windows: string[],
  t: Pick<Thresholds, 'maxItems' | 'quoteMax'>,
): FakeStep[] {
  const answers: Fact[][] = windows.map(() => []);
  for (const label of labels) {
    const wanted = words(label);
    let best = { shared: 0, window: -1, line: '' };
    for (const [index, window] of windows.entries()) {
      for (const raw of window.split('\n')) {
        const line = raw.trim().replace(READER_PREFIX, '');
        if (line.replace(/\s+/g, ' ').length < MIN_QUOTE_CHARS) continue;
        const shared = [...words(line)].filter((word) => wanted.has(word)).length;
        if (shared > best.shared) best = { shared, window: index, line };
      }
    }
    // A label that shares no word with any line is not answered: the table counts it as missed.
    answers[best.window]?.push({
      text: label,
      quote: best.line.slice(0, t.quoteMax),
      kind: 'fact',
    });
  }
  return answers.map((items) => ({ answer: { items: items.slice(0, t.maxItems) } }));
}

/** A wrong answer or endpoint trouble is one failed call. A refused key ends the run: main says so. */
const failedCall = (error: unknown) =>
  error instanceof BadAnswer || (error instanceof EndpointTrouble && error.kind !== 'unauthorized');

export const task: EvalTask = {
  problem(line) {
    if (line.kind !== 'session' && line.kind !== 'upload')
      return '"kind" must be session or upload';
    if (typeof line.text !== 'string' || line.text.trim() === '') {
      return '"text" must be a string that is not empty';
    }
    const statement = (label: unknown) =>
      typeof label === 'string' && label.trim() !== '' && label.length <= LABEL_MAX;
    if (!Array.isArray(line.keep) || !line.keep.every(statement)) {
      return `"keep" must be a list of statements of 1 to ${LABEL_MAX} characters`;
    }
    return null;
  },

  labels: (line) => line.keep as string[],

  async run(item, model, t) {
    const kind = item.kind as 'session' | 'upload';
    // What the worker reads: capture stores a source redacted (createSource), so a secret in the set
    // never reaches the model.
    const source = redact(String(item.text)).text;
    const windows = cutWindows({ kind, text: source }, t);
    const provider =
      model.provider === 'labels'
        ? createFakeProvider(labelSteps(item.keep, windows, t))
        : model.provider;
    const by: Record<string, number> = {};
    const run: ItemRun = {
      outputs: [],
      droppedByRule: 0,
      droppedBy: by,
      calls: 0,
      failedCalls: 0,
      charsRead: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
    };
    const pay = (usage: ModelUsage) => {
      run.inputTokens += usage.inputTokens;
      run.outputTokens += usage.outputTokens;
      run.costMicroUsd += costMicroUsd(model.entry, usage, false);
    };
    for (const window of windows) {
      const { system, user } = extractPrompt(kind, window);
      const request: ModelRequest = {
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 2_000,
        ...requestSchema('extract_answer', ExtractAnswer),
      };
      run.calls += 1;
      run.charsRead += window.length;
      // ExtractReply, as prepareExtraction's schema: a malformed or ninth item is dropped by
      // screenItems on its own, not the whole answer.
      const answer = await provider.complete(request, ExtractReply).catch((error: unknown) => {
        if (!failedCall(error)) throw error;
        run.failedCalls += 1;
        // An answer that came back 200 and could not be used was paid for: it carries its usage.
        // So may a call that timed out (or ended 504 or 408): it carries the worker's estimate.
        if ((error instanceof BadAnswer || error instanceof EndpointTrouble) && error.usage) {
          pay(error.usage);
        }
        return null;
      });
      if (!answer) continue;
      pay(answer.usage);
      // The worker's own drop rules and storable: applyExtraction calls the same function.
      const { kept, droppedBy } = screenItems(answer.value.items, { window, source, system }, t);
      for (const [reason, n] of Object.entries(droppedBy)) {
        by[reason] = (by[reason] ?? 0) + n;
        run.droppedByRule += n;
      }
      run.outputs.push(...kept.map((c) => ({ text: c.text, kind: c.kind, quote: c.quote })));
    }
    return run;
  },

  /** The drops by reason, each with its share of the items the model answered. Numbers only. */
  summary(_items, runs) {
    const answered = runs.reduce((n, run) => n + run.outputs.length + run.droppedByRule, 0);
    const by: Record<string, number> = {};
    for (const run of runs) {
      for (const [reason, n] of Object.entries(run.droppedBy ?? {})) {
        by[reason] = (by[reason] ?? 0) + n;
      }
    }
    const share = (n: number) => (answered === 0 ? '-' : `${((n / answered) * 100).toFixed(1)}%`);
    const reasons = Object.entries(by).map(([reason, n]) => `${reason} ${n} (${share(n)})`);
    return [`dropped by reason, of ${answered} items answered: ${reasons.join(', ') || 'none'}`];
  },
};
