import { log } from '@onebrain/core';
import { errorText } from '../../embeddings/remote.ts';
import { DEFAULT_THRESHOLDS, thresholds } from '../../loop/thresholds.ts';
import { LoopWait } from '../../models/errors.ts';
import type { LoopDeps } from '../../types.ts';
import type { DreamRun } from '../steps.ts';
import type { Point } from './resume.ts';

/** The neighbours one memory is offered at most: mergeNeighbours, or its default when no count. */
export function neighbourLimit(deps: LoopDeps): number {
  const { mergeNeighbours } = thresholds(deps.env);
  return Number.isInteger(mergeNeighbours) && mergeNeighbours > 0
    ? mergeNeighbours
    : DEFAULT_THRESHOLDS.mergeNeighbours;
}

/**
 * The embedding model of the run's workspace, asked before a step reads any memory: an embedder that
 * fails throws LoopWait, so the pass ends waited, not done, and the next one reads the same ones.
 */
export async function embeddingModel(
  deps: LoopDeps,
  run: DreamRun,
  waits: string,
): Promise<string> {
  try {
    return (await deps.embedder(run.workspaceId)).modelId;
  } catch (error) {
    log.warn(waits, { workspaceId: run.workspaceId, runId: run.id, error: errorText(error) });
    throw new LoopWait('endpoint');
  }
}

/**
 * A step's walk over `rows`, one at a time. It stops before a row `ends` names, at one `one` answers
 * false for, and at a wait for the model (LoopWait, logged as `waits`). `last` is the point after the
 * last row it finished, `from` when none; `point` answers null for a row that moves it nowhere.
 */
export async function walk<Row>(
  run: DreamRun,
  from: Point,
  rows: readonly Row[],
  step: {
    waits: string;
    ends(row: Row, index: number): boolean;
    one(row: Row): Promise<boolean>;
    point(row: Row): Point | null;
  },
): Promise<{ last: Point; stopped: boolean }> {
  let last = from;
  for (const [index, row] of rows.entries()) {
    if (step.ends(row, index)) return { last, stopped: true };
    try {
      if (!(await step.one(row))) return { last, stopped: true };
    } catch (error) {
      if (!(error instanceof LoopWait)) throw error;
      log.info(step.waits, { workspaceId: run.workspaceId, runId: run.id, reason: error.reason });
      return { last, stopped: true };
    }
    last = step.point(row) ?? last;
  }
  return { last, stopped: false };
}
