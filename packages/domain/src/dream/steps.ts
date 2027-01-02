import type { LoopDeps } from '../types.ts';
import { archiveUnused } from './steps/archive.ts';
import { settleContradictions } from './steps/contradictions.ts';
import { linkDuplicates } from './steps/links.ts';
import { mergeDuplicates } from './steps/merge.ts';
import { rewriteTimeBound } from './steps/time.ts';

/** One dream pass over one place: a folder, or one person's private memories. */
export type DreamRun = {
  id: string;
  workspaceId: string;
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
};

/**
 * One step of a dream pass. It answers how many memories it changed. `signal` is the job's: a step
 * that walks many memories stops between them when it aborts, and the pass then ends failed.
 */
export type DreamStep = (deps: LoopDeps, run: DreamRun, signal?: AbortSignal) => Promise<number>;

/**
 * The dream pass's steps, in the order they run. Each step's count goes to its dream_runs column:
 * merged, linked, settled, rewritten, archived. A task fills its own step file and never edits this list.
 */
export const DREAM_STEPS: readonly (readonly [string, DreamStep])[] = [
  ['mergeDuplicates', mergeDuplicates],
  ['linkDuplicates', linkDuplicates],
  ['settleContradictions', settleContradictions],
  ['rewriteTimeBound', rewriteTimeBound],
  ['archiveUnused', archiveUnused],
];
