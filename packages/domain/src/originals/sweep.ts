import { type Env, type FileStore, log } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/** A stored value younger than this is left alone: it covers an upload that has not committed yet. */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Keys one originals_known statement is asked about. */
export const SWEEP_BATCH = 500;
/** A run may delete this many whatever share of the store they are. */
export const SWEEP_GUARD_FILES = 20;

export type SweepReport = {
  seen: number; // files the store listed: "the stored files" of the guard
  young: number; // newer than 24 hours: left alone, not asked about
  kept: number; // a file_blobs row points at them
  deleted: number; // no row, older than 24 hours: gone
  skipped: number; // a listed key that is not '<uuid>/<uuid>': left alone
  failed: number; // a delete that threw: the next run takes it again
  pruned: number; // rows of a board's saves that originals_prune_boards let go: gone
  refused: 'no_rows' | 'too_many' | null; // the guard that held: this run deleted no orphan
};

const STORE_KEY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

/**
 * The daily originals-sweep job: deletes originals that no file_blobs row points at and that are older than
 * ORPHAN_MIN_AGE_MS (purged files, deleted workspaces, uploads that failed after their put). Null without a
 * store.
 *
 * First, board history: originals_prune_boards keeps a board's newest save of each minute for an hour, of each
 * UTC clock hour for 7 days, and its newest after that. Their bytes are deleted without the guard, as the
 * database named them and checked under the files' locks that no row can point at them again. Accepted: a
 * version whose save went answers the newest save kept before it, or none, and a restore of one is refused.
 *
 * Then two passes, as the guard needs the whole picture before the first orphan goes. Pass 1 asks
 * originals_known about every old key: one it does not return is an orphan, and a failed statement throws, so
 * an unanswered key is never deleted. Pass 2 deletes; a failed delete waits for the next run. An aborted
 * `signal` stops before the next statement or delete.
 *
 * This cannot delete live bytes: a row comes to point at a key only through an upload (a new key, younger than
 * 24 hours, as the bytes are put before the row) or a text restore (it copies the key of an existing row). So once a key's last row is gone, none comes back.
 *
 * The guard keeps an empty or wrong database (restored without its rows, a new one, a worker pointed at
 * another) from emptying the store. No orphan is deleted, and an error is logged, on:
 * - 'no_rows': there are orphans and the database has no file_blobs row at all;
 * - 'too_many': the orphans are more than half of the stored files and more than SWEEP_GUARD_FILES, or than
 *   ORIGINALS_SWEEP_ALLOW when that is higher.
 * A run is refused each night until the rows are back or an operator acts: after purging most originals, or
 * deleting one of two workspaces, set ORIGINALS_SWEEP_ALLOW to the error line's `orphans` for one night.
 * Accepted: where every last original was purged, the leftovers stay (sealed) until the next upload.
 *
 * No audit event: worker bookkeeping, and a refused run is no workspace's. Logs and the report hold counts,
 * the guard's name and error names only, never a key, path or file name.
 */
export async function sweepOriginals(
  deps: { db: Db; files?: FileStore; env?: Pick<Env, 'ORIGINALS_SWEEP_ALLOW'> },
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<SweepReport | null> {
  const store = deps.files;
  if (!store) return null;
  const report: SweepReport = {
    seen: 0,
    young: 0,
    kept: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    pruned: 0,
    refused: null,
  };
  const orphans: string[] = []; // old keys no row points at: deleted only after the guard

  const remove = async (key: string) => {
    try {
      await store.delete(key);
      report.deleted += 1;
    } catch (error) {
      report.failed += 1;
      // The name only: a file system error's message holds the path.
      log.warn('Could not delete an orphaned original', {
        name: error instanceof Error ? error.name : 'Error',
      });
    }
  };

  // A board's history first. A key whose delete fails is an orphan the next run takes.
  if (signal?.aborted) return report;
  const [prune] = await deps.db.execute<{ pruned: number; freed: string[] }>(
    sql`select pruned, freed from originals_prune_boards()`,
  );
  report.pruned = prune?.pruned ?? 0;
  for (const key of prune?.freed ?? []) {
    if (signal?.aborted) return report;
    await remove(key);
  }

  // Pass 1: decide. False when the run was aborted.
  const settle = async (keys: string[]): Promise<boolean> => {
    if (keys.length === 0) return true;
    if (signal?.aborted) return false;
    // Keys only, across workspaces: a definer function granted to onebrain_worker. One array
    // parameter; every key passed STORE_KEY, so the literal needs no quoting.
    const rows = await deps.db.execute<{ key: string }>(
      sql`select originals_known(${`{${keys.join(',')}}`}::text[]) as key`,
    );
    const known = new Set(rows.map((row) => row.key));
    for (const key of keys) {
      if (known.has(key)) report.kept += 1;
      else orphans.push(key);
    }
    return true;
  };

  let batch: string[] = [];
  for await (const entry of store.list('')) {
    report.seen += 1;
    if (!STORE_KEY.test(entry.key)) {
      report.skipped += 1;
    } else if (now.getTime() - entry.modifiedAt.getTime() < ORPHAN_MIN_AGE_MS) {
      report.young += 1;
    } else {
      batch.push(entry.key);
      if (batch.length === SWEEP_BATCH) {
        if (!(await settle(batch))) return report;
        batch = [];
      }
    }
  }
  if (!(await settle(batch))) return report;

  // The guard: never empty the store on an empty or wrong database.
  if (orphans.length > 0) {
    const [row] = await deps.db.execute<{ present: boolean }>(
      sql`select originals_exist() as present`,
    );
    if (!row?.present) report.refused = 'no_rows';
  }
  const allowed = Math.max(SWEEP_GUARD_FILES, deps.env?.ORIGINALS_SWEEP_ALLOW ?? 0);
  if (report.refused === null && orphans.length > allowed && orphans.length * 2 > report.seen) {
    report.refused = 'too_many';
  }
  if (report.refused !== null) {
    log.error('The originals sweep deleted nothing', {
      reason: report.refused,
      stored: report.seen,
      orphans: orphans.length,
    });
    return report;
  }

  // Pass 2: delete.
  for (const key of orphans) {
    if (signal?.aborted) break;
    await remove(key);
  }
  return report;
}
