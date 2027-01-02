import type { BatchItem, LoopDeps, PreparedCall } from '../types.ts';
import { applyExtraction, dueExtractions, failExtraction, prepareExtraction } from './extract.ts';
import type { LoopState } from './guard.ts';
import type { DraftMeta } from './propose/create.ts';

/** What the batch job (batches.ts, task 07) needs of a kind of model call. */
export type BatchKind = {
  /** What waits to be submitted in this workspace, ids only. */
  due(deps: LoopDeps, state: LoopState): Promise<BatchItem[]>;
  /** The call for one item, or null when there is nothing to do any more. */
  prepare(deps: LoopDeps, item: BatchItem): Promise<PreparedCall | null>;
  /** Writes one result, with a draft's `readAt` (task 204). Safe to run twice for the same id. */
  apply(deps: LoopDeps, item: BatchItem, answer: unknown, meta: DraftMeta): Promise<void>;
  /** One item's call failed for good at the provider. */
  fail(deps: LoopDeps, item: BatchItem, errorKind: string): Promise<void>;
};

function extractionId(item: BatchItem): string {
  if (!item.extractionId) throw new Error('An extract batch item has no extraction id');
  return item.extractionId;
}

/** The two kinds of batched call. The task that owns a kind fills its functions and never edits this list. */
export const BATCH_KINDS: Record<'extract' | 'draft', BatchKind> = {
  extract: {
    due: dueExtractions,
    prepare: async (deps, item) => prepareExtraction(deps, extractionId(item)),
    apply: async (deps, item, answer, meta) =>
      applyExtraction(deps, extractionId(item), answer, meta),
    fail: async (deps, item, errorKind) => failExtraction(deps, extractionId(item), errorKind),
  },
  // The loop drafts nothing (DEV-32643). The kind stays for a batch that was open at the provider
  // when that shipped: the batch job still closes it, counts what it cost and deletes it there
  // (batches.ts), and its answers are dropped here.
  draft: {
    due: async () => [],
    prepare: async () => null,
    apply: async () => {},
    fail: async () => {},
  },
};
