import { type Env, type FileStore, log } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { ORPHAN_MIN_AGE_MS, SWEEP_GUARD_FILES } from '../originals/sweep.ts';

export type TranscriptsSweepReport = {
  seen: number; // objects the store listed: "the stored objects" of the guard
  young: number; // newer than 24 hours: left alone, not asked about
  kept: number; // a row names them
  deleted: number; // no row, older than 24 hours: gone
  skipped: number; // a listed key that is not '<uuid>/<uuid>': left alone
  failed: number; // a delete that threw: the next run takes it again
  refused: 'no_rows' | 'too_many' | null; // the guard that held: this run deleted nothing
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const STORE_KEY = new RegExp(`^(${UUID})/(${UUID})$`);

/**
 * The daily transcripts-sweep job (task 19, DEV-20381): deletes from the transcripts store every
 * object that no source_items row names any more (content_blob) and that is older than
 * ORPHAN_MIN_AGE_MS: a deleted source's, a purged folder's, a deleted workspace's, a body removed
 * at its keep time or replaced by an erasure whose delete failed, and one a failed capture or a
 * rolled-back move left. Answers null, and reads nothing, when the worker has no transcripts
 * store. It lists only the transcripts area, never an original.
 *
 * Two passes, as the originals sweep (originals/sweep.ts), because the guard needs the whole
 * picture before the first orphan goes. Pass 1 lists the store; for each key older than 24 hours
 * it asks, once per workspace, which blobs that workspace's rows name (transcripts_blobs,
 * packages/db/sql/354-transcripts-sweep.sql: content_blob has no index, so one range scan per
 * workspace, not one per batch of keys) and remembers the orphans. Pass 2 deletes them one by
 * one; a delete that throws is counted and the next run takes it again. An aborted `signal` stops
 * the run, and before the guard nothing is deleted.
 *
 * Why this cannot delete a live body: every write of a body makes a new uuid, and its object is
 * younger than 24 hours until the row that names it commits. So an object 24 hours old can only
 * lose its row, never gain one, and a set read after `now` is safe to compare it against.
 *
 * The guard, the originals sweep's: no orphan is deleted, `refused` says why, and one error an
 * operator sees is logged, when 'no_rows' (there are orphans and no row names any object) or
 * 'too_many' (the orphans are more than half of the listed objects and more than
 * SWEEP_GUARD_FILES, or than TRANSCRIPTS_SWEEP_ALLOW when the operator set it higher). The delete
 * of one of two workspaces is dealt with by TRANSCRIPTS_SWEEP_ALLOW set to the error line's
 * `orphans` for one night. No audit event: worker bookkeeping. Nothing logged or returned holds a
 * key: counts, a guard's name and an error's name only.
 */
export async function sweepTranscripts(
  deps: { db: Db; transcripts?: FileStore; env?: Pick<Env, 'TRANSCRIPTS_SWEEP_ALLOW'> },
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<TranscriptsSweepReport | null> {
  const store = deps.transcripts;
  if (!store) return null;
  const report: TranscriptsSweepReport = {
    seen: 0,
    young: 0,
    kept: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    refused: null,
  };
  const orphans: string[] = []; // old keys no row names: deleted only after the guard

  // The blobs a workspace's rows name, read the first time the listing meets the workspace.
  const known = new Map<string, Set<string>>();
  const blobsOf = async (workspaceId: string): Promise<Set<string>> => {
    const cached = known.get(workspaceId);
    if (cached) return cached;
    const rows = await deps.db.execute<{ blob: string }>(
      sql`select transcripts_blobs(${workspaceId}::uuid) as blob`,
    );
    const blobs = new Set(rows.map((row) => row.blob));
    known.set(workspaceId, blobs);
    return blobs;
  };

  // Pass 1: decide.
  for await (const entry of store.list('')) {
    if (signal?.aborted) return report;
    report.seen += 1;
    const [, workspaceId, blob] = STORE_KEY.exec(entry.key) ?? [];
    if (!workspaceId || !blob) {
      report.skipped += 1;
    } else if (now.getTime() - entry.modifiedAt.getTime() < ORPHAN_MIN_AGE_MS) {
      report.young += 1;
    } else if ((await blobsOf(workspaceId)).has(blob)) {
      report.kept += 1;
    } else {
      orphans.push(entry.key);
    }
  }

  // The guard: never empty the store on an empty or wrong database. A blob already read answers
  // the question, so transcripts_exist (a scan of source_items) runs only when none was.
  if (orphans.length > 0 && ![...known.values()].some((blobs) => blobs.size > 0)) {
    const [row] = await deps.db.execute<{ present: boolean }>(
      sql`select transcripts_exist() as present`,
    );
    if (!row?.present) report.refused = 'no_rows';
  }
  const allowed = Math.max(SWEEP_GUARD_FILES, deps.env?.TRANSCRIPTS_SWEEP_ALLOW ?? 0);
  if (report.refused === null && orphans.length > allowed && orphans.length * 2 > report.seen) {
    report.refused = 'too_many';
  }
  if (report.refused !== null) {
    log.error('The transcripts sweep deleted nothing', {
      reason: report.refused,
      stored: report.seen,
      orphans: orphans.length,
    });
    return report;
  }

  // Pass 2: delete.
  for (const key of orphans) {
    if (signal?.aborted) break;
    try {
      await store.delete(key);
      report.deleted += 1;
    } catch (error) {
      report.failed += 1;
      // The name only: a store error's message can hold the key.
      log.warn('Could not delete an orphaned transcript', {
        name: error instanceof Error ? error.name : 'Error',
      });
    }
  }
  return report;
}
