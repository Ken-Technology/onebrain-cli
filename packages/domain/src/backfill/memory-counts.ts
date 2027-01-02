import { withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { WorkerDeps } from '../types.ts';

/**
 * Memories one page of a workspace's first fill counts: one index walk and one short lock (500
 * pages for a million memories).
 */
export const MEMORY_COUNTS_PAGE = 2_000;
/** A run starts no page after this long, so it ends well inside its queue's time. */
export const MEMORY_COUNTS_BUDGET_MS = 4 * 60_000;
/** Pages in a row that found a write holding the fill lock before a run leaves the workspace to the next. */
export const MEMORY_COUNTS_BUSY_TRIES = 3;

export type MemoryCountsOptions = {
  /** pg-boss aborts it when the job expires or the worker stops: the run ends between pages. */
  signal?: AbortSignal | undefined;
  pageSize?: number;
  budgetMs?: number;
};
export type MemoryCountsRun = {
  /** Memories the first fill counted in this run. */
  filled: number;
  /** Workspaces whose first fill ended in this run. */
  workspaces: number;
  /** Count rows the fold removed. */
  compacted: number;
};

/**
 * The memory-counts job (DEV-20542), one run. First the fill: for each workspace that existed
 * when the count triggers were made and is not counted through yet, it counts the memories the
 * workspace already holds, a page of MEMORY_COUNTS_PAGE at a time in id order, each page its own
 * transaction (memory_counts_fill, packages/db/sql/345-memory-counts.sql). A migration may not
 * read memories, and one statement over a million rows would hold every writer; a page holds the
 * workspace's writers for the time it takes to walk 2,000 index entries. A run that is aborted
 * or out of time goes on in the next one, from the cursor the last committed page left; so does a
 * workspace whose page found a write holding its fill lock MEMORY_COUNTS_BUSY_TRIES times. Then it
 * folds the rows the triggers added (memory_counts_compact): a count is the sum of its key's
 * rows, and the fold keeps that to one row a key. Nothing here reads a memory's content, and
 * nothing is logged but numbers.
 */
export async function tendMemoryCounts(
  deps: Pick<WorkerDeps, 'db'>,
  options: MemoryCountsOptions = {},
): Promise<MemoryCountsRun> {
  const pageSize = options.pageSize ?? MEMORY_COUNTS_PAGE;
  const budget = options.budgetMs ?? MEMORY_COUNTS_BUDGET_MS;
  const started = Date.now();
  const out = () => options.signal?.aborted === true || Date.now() - started >= budget;
  const run: MemoryCountsRun = { filled: 0, workspaces: 0, compacted: 0 };

  const pending = await deps.db.execute<{ id: string }>(
    sql`select memory_count_fills_pending() as id`,
  );
  for (const { id } of pending) {
    let busy = 0;
    for (;;) {
      if (out()) return run; // the fold waits for a run with time left: it is one statement
      const [page] = await withWorkspaceWorker(deps.db, id, (tx) =>
        tx.execute<{ counted: number; done: boolean }>(
          sql`select counted, done from memory_counts_fill(${id}::uuid, ${pageSize}::integer)`,
        ),
      );
      const counted = Number(page?.counted ?? 0);
      if (counted < 0) {
        // A write held the fill lock for two seconds: try again, then leave it to the next run.
        busy += 1;
        if (busy >= MEMORY_COUNTS_BUSY_TRIES) break;
        continue;
      }
      busy = 0;
      run.filled += counted;
      if (page?.done !== false) {
        run.workspaces += 1;
        break;
      }
    }
  }
  if (out()) return run;
  const [fold] = await deps.db.execute<{ removed: number }>(
    sql`select memory_counts_compact() as removed`,
  );
  run.compacted = Number(fold?.removed ?? 0);
  return run;
}
