import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { errorFields } from '../errors.ts';
import type { WorkerDeps } from '../types.ts';
import { transcriptKey } from './shared.ts';

/** Rows of a workspace one transaction looks at, by id. */
export const EXPIRE_WINDOW_ROWS = 500;
/** A run starts no window after this long, so it ends inside its queue's 15 minutes. */
export const EXPIRE_BUDGET_MS = 600_000;
/** Objects deleted at once after a window commits. */
const DELETES_AT_ONCE = 16;
/** Where the walk of a workspace's rows starts: before every id. */
const FIRST = '00000000-0000-0000-0000-000000000000';

export type TranscriptExpireOptions = {
  /** pg-boss aborts it when the job expires or the worker stops: the run ends between windows. */
  signal?: AbortSignal | undefined;
  budgetMs?: number;
  windowRows?: number;
};
export type TranscriptExpireReport = {
  outcome: 'done' | 'stopped' | 'budget';
  workspaces: number; // workspaces with a keep time, an active key and no delete requested: looked at
  removed: number; // bodies removed
  withoutSummary: number; // of those, removed with no summary
  noStore: number; // due, but the body is in a store this worker does not have: left
  objectsLeft: number; // objects whose delete failed after the commit: the sweep takes them
  failed: number; // workspaces whose run stopped on an error; the next run takes them again
};
type Removal = { blob: string | null; summary: boolean };
type Window = { removed: Removal[]; noStore: number; last: string | null };

/**
 * The daily transcript-expire job (task 21, DEV-20381). Only where the server has
 * TRANSCRIPT_RETENTION=on; elsewhere it answers null at once and reads nothing. For every
 * workspace with a keep time, an active key and no delete requested (transcript_expire_workspaces,
 * which also stamps the job's first run there), it walks the workspace's rows by id, a window at a
 * time, and removes the body of each session transcript_expire_due finds due
 * (packages/db/sql/355-transcript-expire.sql, where the three conditions of spec 7.3 live). Each
 * window is one worker transaction; transcript_expire checks each row again under its lock,
 * empties content_enc, clears content_blob, stamps content_removed_at and records one
 * source.expire event, the run's request id on each. After the commit the removed objects are
 * deleted from the store; one whose delete fails has no row, so the transcripts sweep takes it. A
 * due body in a store this worker cannot reach is left (noStore). It deletes no row: the summary,
 * the extractions, the memories and their quotes stay. It never selects or decrypts a body. A run
 * starts no window after EXPIRE_BUDGET_MS, and none once its signal aborts; what is left waits
 * for the next day. A workspace that fails is logged by id and error name, and the others still
 * run. Logs ids and counts only.
 */
export async function expireTranscripts(
  deps: WorkerDeps,
  options: TranscriptExpireOptions = {},
): Promise<TranscriptExpireReport | null> {
  if (deps.env.TRANSCRIPT_RETENTION !== 'on') return null;
  const budget = options.budgetMs ?? EXPIRE_BUDGET_MS;
  const rows = options.windowRows ?? EXPIRE_WINDOW_ROWS;
  const started = Date.now();
  const requestId = randomUUID();
  const report: TranscriptExpireReport = {
    outcome: 'done',
    workspaces: 0,
    removed: 0,
    withoutSummary: 0,
    noStore: 0,
    objectsLeft: 0,
    failed: 0,
  };
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const listed = await deps.db.execute<{ id: string }>(
    sql`select transcript_expire_workspaces() as id`,
  );
  for (const { id: workspaceId } of listed) {
    report.workspaces += 1;
    try {
      let after: string | null = FIRST;
      while (after !== null) {
        if (options.signal?.aborted) return { ...report, outcome: 'stopped' };
        if (Date.now() - started >= budget) return { ...report, outcome: 'budget' };
        const window = await expireWindow(deps, workspaceId, after, rows, requestId);
        report.noStore += window.noStore;
        report.removed += window.removed.length;
        report.withoutSummary += window.removed.filter((row) => !row.summary).length;
        report.objectsLeft += await deleteObjects(deps, workspaceId, window.removed);
        after = window.last;
      }
    } catch (error) {
      report.failed += 1;
      log.error('Could not expire transcripts', {
        workspaceId,
        ...errorFields(error),
      });
    }
  }
  return report;
}

/**
 * One window of a workspace, in one worker transaction: its next `rows` rows by id alone (a walk
 * of the (workspace_id, id) index that stops at the limit), the due sessions among them, and each
 * removed. `last` is where the next window starts, null once the workspace is through.
 */
function expireWindow(
  deps: WorkerDeps,
  workspaceId: string,
  after: string,
  rows: number,
  requestId: string,
): Promise<Window> {
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    // The source.expire events carry it.
    await tx.execute(sql`select set_config('app.request_id', ${requestId}, true)`);
    const window = await tx.execute<{ id: string }>(sql`
      select id from source_items
       where workspace_id = ${workspaceId} and id > ${after}::uuid
       order by id
       limit ${rows}`);
    const last = window.length < rows ? null : (window[window.length - 1]?.id ?? null);
    if (window.length === 0) return { removed: [], noStore: 0, last };
    const due = await tx.execute<{ id: string; in_store: boolean }>(sql`
      select id, in_store
        from transcript_expire_due(${`{${window.map((row) => row.id).join(',')}}`}::uuid[])`);
    const removed: Removal[] = [];
    let noStore = 0;
    for (const row of due) {
      if (row.in_store && !deps.transcripts) {
        noStore += 1;
        continue;
      }
      const [done] = await tx.execute<{ removed: boolean; blob: string | null; summary: boolean }>(
        sql`select removed, blob, summary from transcript_expire(${row.id}::uuid)`,
      );
      if (done?.removed) removed.push({ blob: done.blob, summary: done.summary });
    }
    return { removed, noStore, last };
  });
}

/** After the commit: the removed bodies' objects deleted. Answers how many could not be. */
async function deleteObjects(
  deps: WorkerDeps,
  workspaceId: string,
  removed: Removal[],
): Promise<number> {
  const blobs = removed.flatMap((row) => (row.blob ? [row.blob] : []));
  const store = deps.transcripts;
  // A blob set after this window read the row, on a worker with no store: the sweep's.
  if (!store) return blobs.length;
  let left = 0;
  for (let at = 0; at < blobs.length; at += DELETES_AT_ONCE) {
    await Promise.all(
      blobs.slice(at, at + DELETES_AT_ONCE).map(async (blob) => {
        try {
          await store.delete(transcriptKey(workspaceId, blob));
        } catch (error) {
          left += 1;
          // The name only: a store error's message can hold the key.
          log.warn('Could not delete a removed transcript; the transcripts sweep will', {
            workspaceId,
            name: error instanceof Error ? error.name : 'Error',
          });
        }
      }),
    );
  }
  return left;
}
