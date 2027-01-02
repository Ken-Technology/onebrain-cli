import type {
  BatchItemResult,
  BatchJob,
  BatchStatus,
  ModelAnswer,
  ModelProvider,
  ModelRequest,
  ModelUsage,
} from '@onebrain/core';
import type { z } from 'zod';
import { EndpointTrouble } from './errors.ts';
import { promptChars } from './openai.ts';
import { parseAnswer } from './parse.ts';

export type FakeStep =
  | { answer: unknown }
  | { fail: 'unauthorized' | 'rate_limited' | 'server' | 'timeout' }
  | { text: string };
export type FakeScript = FakeStep[];
export const FAKE_MODEL = 'fake-model';

const STATUS = { unauthorized: 401, rate_limited: 429, server: 503, timeout: null } as const;
const EMPTY: FakeStep = { answer: { items: [] } };
const textOf = (step: { answer: unknown } | { text: string }) =>
  'text' in step ? step.text : (JSON.stringify(step.answer) ?? '');
// The fixed rule: a token is four characters, rounded up.
const usageOf = (request: ModelRequest, text: string): ModelUsage => ({
  inputTokens: Math.ceil(promptChars(request) / 4),
  cachedTokens: 0,
  outputTokens: Math.ceil(text.length / 4),
});

/**
 * A model for tests: it answers from the script it is given, in order, and `{ items: [] }` when
 * the script has run out. It calls nothing. `calls` holds every request it was given.
 */
export function createFakeProvider(script: FakeScript = []) {
  let steps = [...script];
  const calls: ModelRequest[] = [];
  const batches = new Map<
    string,
    { jobs: BatchJob[]; results: BatchItemResult[] | null; cancelled?: true }
  >();
  const cancelled: string[] = []; // every batch id cancelBatch was given
  const deleted: string[] = []; // every batch id deleteBatch deleted
  let failingDeletes = 0;
  let batchCount = 0;
  const next = (): FakeStep => steps.shift() ?? EMPTY;

  const provider: Required<ModelProvider> = {
    capabilities: { strictSchema: true, batch: true },
    async complete<T>(request: ModelRequest, schema: z.ZodType<T>): Promise<ModelAnswer<T>> {
      calls.push(request);
      const step = next();
      if ('fail' in step) throw new EndpointTrouble(step.fail, STATUS[step.fail]);
      const text = textOf(step);
      // An answer that came back and cannot be used was still paid for: it carries its usage.
      const usage = usageOf(request, text);
      // parseAnswer, as a real provider: a fenced answer parses here too.
      return { value: parseAnswer(text, schema, usage), usage, model: FAKE_MODEL };
    },
    async submitBatch(jobs: BatchJob[]): Promise<string> {
      for (const job of jobs) calls.push(job.request);
      batchCount += 1;
      const id = `fake-batch-${batchCount}`;
      batches.set(id, { jobs, results: null });
      return id;
    },
    async batchResults(id: string): Promise<BatchStatus> {
      const batch = batches.get(id);
      if (!batch || batch.cancelled) return { state: 'failed', results: [] };
      return batch.results
        ? { state: 'finished', results: batch.results }
        : { state: 'running', results: [] };
    },
    // A cancelled batch ends at once with no result; a finished one stays as it is.
    async cancelBatch(id: string): Promise<void> {
      cancelled.push(id);
      const batch = batches.get(id);
      if (batch && !batch.results) batch.cancelled = true;
    },
    async deleteBatch(id: string): Promise<boolean> {
      if (failingDeletes > 0) {
        failingDeletes -= 1;
        throw new EndpointTrouble('server', 503);
      }
      const batch = batches.get(id);
      if (batch && !batch.results && !batch.cancelled) return false; // still running
      batches.delete(id);
      deleted.push(id);
      return true;
    },
  };
  return Object.assign(provider, {
    calls,
    cancelled,
    deleted,
    /** The ids of the batches it still holds. */
    held: () => [...batches.keys()],
    /** The next `count` deleteBatch calls fail with endpoint trouble. */
    failDeletes(count: number): void {
      failingDeletes = count;
    },
    /** Replaces what is left of the script. */
    script(nextSteps: FakeStep[]): void {
      steps = [...nextSteps];
    },
    /** Finishes every running batch: one step per job, in order. A result holds the raw text, as a real batch does. */
    finishBatches(): void {
      for (const batch of batches.values()) {
        if (batch.results || batch.cancelled) continue;
        batch.results = batch.jobs.map(({ customId, request }): BatchItemResult => {
          const step = next();
          if ('fail' in step) return { customId, ok: false, errorKind: step.fail };
          const text = textOf(step);
          return { customId, ok: true, text, usage: usageOf(request, text) };
        });
      }
    },
  });
}
