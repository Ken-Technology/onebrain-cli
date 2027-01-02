import { randomUUID } from 'node:crypto';
import { type FileStore, log } from '@onebrain/core';
import { type Db, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { transcriptKey } from '../transcripts/shared.ts';
import type { WorkerDeps } from '../types.ts';

/** Rows one batch looks at at most, and the stored bytes it moves at most (at least one row). */
export const MOVE_BATCH_ROWS = 100;
export const MOVE_BATCH_BYTES = 50_000_000;
/** A run starts no batch after this long, so it ends well inside its queue's 15 minutes. */
export const MOVE_BUDGET_MS = 10 * 60_000;
/**
 * Store errors in a row, with no row moved between them, after which a run fails: one row whose
 * upload keeps failing is skipped, and a store that is down does not walk the whole table.
 */
export const MOVE_STORE_ERRORS = 5;
const FIRST = '00000000-0000-0000-0000-000000000000';

export type MoveOptions = {
  /** pg-boss aborts it when the job expires or the worker stops: the run ends between batches. */
  signal?: AbortSignal | undefined;
  budgetMs?: number;
  batchRows?: number;
  batchBytes?: number;
};
/**
 * How a run ended: `no_store` (this worker has no transcripts store), `idle` (not started,
 * stopped, the pass is through, or another run holds the job), `done` (it walked every
 * workspace, or there was none to walk), `stopped` (its signal aborted) or `budget` (its time is
 * up; the next run goes on).
 */
export type MoveOutcome = 'no_store' | 'idle' | 'done' | 'stopped' | 'budget';
export type MoveRun = { outcome: MoveOutcome; moved: number; skipped: number; bytes: number };
type Batch = { moved: number; skipped: number; bytes: number; last: string | null };
/** The store errors of a run since its last moved row. */
type Streak = { errors: number };

/**
 * The transcripts-move job (task 18, DEV-20381), one run: while an operator has it started
 * (transcripts_move_start, packages/db/sql/353-transcripts-move.sql), it moves the body of every
 * stored session from source_items.content_enc to the transcripts store, workspace by workspace
 * (active keys, by id), row by row by id. The object is the column's sealed bytes as they are
 * (the same encryptField output, the row's id as associated data), under transcriptKey(workspace,
 * a new uuid): it is written, read back and compared, and only then is the column emptied, while
 * the row still holds those bytes (transcripts_move_set). Nothing is decrypted. Each batch is one
 * worker transaction holding the job's state row, so a stop waits for it and two runs never move
 * at once. A run that walks every workspace and moves nothing ends the pass. A row whose upload or
 * read-back throws is skipped and the batch goes on, as every run starts from the first row and one
 * such row would otherwise stop the move for good; after MOVE_STORE_ERRORS of them in a row, with
 * no row moved between them, the run fails and its batch rolls back. A crash or a rollback can
 * leave objects no row names; the transcripts sweep deletes them a day later. Logs ids and counts,
 * never content.
 *
 * The operator starts it with `select transcripts_move_start()`, stops it with
 * `select transcripts_move_stop()` (after the batch it is on) and reads where it is with
 * `select * from transcripts_move_status()`, as the database's owner. Start it only on a build
 * whose readers all go through readSourceBody and whose erasure writes a moved body to the store.
 */
export async function moveTranscripts(
  deps: WorkerDeps,
  options: MoveOptions = {},
): Promise<MoveRun> {
  const run = { moved: 0, skipped: 0, bytes: 0 };
  const end = (outcome: MoveOutcome): MoveRun => ({ outcome, ...run });
  const store = deps.transcripts;
  if (!store) return end('no_store');
  const budget = options.budgetMs ?? MOVE_BUDGET_MS;
  const limits = {
    rows: options.batchRows ?? MOVE_BATCH_ROWS,
    bytes: options.batchBytes ?? MOVE_BATCH_BYTES,
  };
  const started = Date.now();
  const streak: Streak = { errors: 0 };
  let workspaceId = await nextWorkspace(deps.db, FIRST);
  let after = FIRST;
  while (workspaceId) {
    if (options.signal?.aborted) return end('stopped');
    if (Date.now() - started >= budget) return end('budget');
    const at = { workspaceId, after };
    const batch = await withWorkspaceWorker(deps.db, at.workspaceId, (tx) =>
      step(tx, store, at.workspaceId, at.after, limits, streak),
    );
    if (!batch) return end('idle');
    run.moved += batch.moved;
    run.skipped += batch.skipped;
    run.bytes += batch.bytes;
    if (batch.last) {
      after = batch.last;
    } else {
      workspaceId = await nextWorkspace(deps.db, workspaceId);
      after = FIRST;
    }
  }
  if (run.moved === 0) await deps.db.execute(sql`select transcripts_move_finish()`);
  return end('done');
}

/** The first workspace after `after`, by id, whose key is active (341-recompress.sql). */
async function nextWorkspace(db: Db, after: string): Promise<string | null> {
  const [row] = await db.execute<{ id: string | null }>(
    sql`select recompress_next_workspace(${after}::uuid) as id`,
  );
  return row?.id ?? null;
}

/**
 * One batch: the job claimed, then the next `limits.rows` rows of the workspace after `after`, by
 * id alone (a walk of the (workspace_id, id) index that stops at the limit), and of those the
 * sessions whose body is still in content_enc moved one by one, up to `limits.bytes`. Answers
 * null when the job may not run, and `last: null` when the workspace has no row after `after`.
 */
async function step(
  tx: Tx,
  store: FileStore,
  workspaceId: string,
  after: string,
  limits: { rows: number; bytes: number },
  streak: Streak,
): Promise<Batch | null> {
  const [claim] = await tx.execute<{ claimed: boolean }>(
    sql`select transcripts_move_claim() as claimed`,
  );
  if (!claim?.claimed) return null;
  const window = await tx.execute<{ id: string }>(sql`
    select id from source_items
     where workspace_id = ${workspaceId} and id > ${after}::uuid
     order by id
     limit ${limits.rows}`);
  if (window.length === 0) return { moved: 0, skipped: 0, bytes: 0, last: null };
  const looks = await tx.execute<{ id: string; size: number }>(sql`
    select id, octet_length(content_enc) as size from source_items
     where workspace_id = ${workspaceId}
       and id = any(${`{${window.map((row) => row.id).join(',')}}`}::uuid[])
       and kind = 'session' and content_enc is not null and content_blob is null
       and content_removed_at is null`);
  const sizes = new Map(looks.map((row) => [row.id, row.size]));
  const batch: Batch = { moved: 0, skipped: 0, bytes: 0, last: after };
  let read = 0;
  for (const { id } of window) {
    const size = sizes.get(id);
    if (size !== undefined) {
      if (read > 0 && read + size > limits.bytes) break; // the next batch starts here
      read += size;
      const moved = await moveOne(tx, store, workspaceId, id, streak);
      if (moved === null) {
        batch.skipped += 1;
      } else {
        batch.moved += 1;
        batch.bytes += moved;
      }
    }
    batch.last = id;
  }
  if (batch.moved + batch.skipped > 0) {
    await tx.execute(sql`
      select transcripts_move_save(${batch.moved}::integer, ${batch.bytes}::bigint,
                                   ${batch.skipped}::integer)`);
  }
  return batch;
}

/**
 * One row: its sealed bytes read (as base64 both ways), written under a
 * new blob, read back and compared, and only then the column emptied, while the row still holds
 * those bytes. An object that does not read back the same, or a row changed or gone in between,
 * is skipped and its object deleted. So is a row whose upload or read-back throws, with one line,
 * until that is the MOVE_STORE_ERRORS-th such error since a row last moved (`streak`): that one is
 * thrown, and fails the run. Answers the bytes moved, or null when skipped.
 */
async function moveOne(
  tx: Tx,
  store: FileStore,
  workspaceId: string,
  id: string,
  streak: Streak,
): Promise<number | null> {
  const [row] = await tx.execute<{ value: string }>(sql`
    select encode(content_enc, 'base64') as value from source_items
     where workspace_id = ${workspaceId} and id = ${id} and content_enc is not null`);
  if (!row) return null;
  const bytes = Buffer.from(row.value, 'base64');
  const blob = randomUUID();
  const key = transcriptKey(workspaceId, blob);
  let back: Uint8Array | null;
  try {
    await store.put(key, bytes);
    back = await store.get(key);
  } catch (error) {
    streak.errors += 1;
    // The name only: a store error's message can hold the key.
    log.error('Could not write a transcript to the store; it stays in Postgres', {
      workspaceId,
      rowId: id,
      name: error instanceof Error ? error.name : 'Error',
    });
    await drop(store, key);
    if (streak.errors >= MOVE_STORE_ERRORS) throw error;
    return null;
  }
  if (!back || !bytes.equals(back)) {
    log.error('A moved transcript did not read back as written; it stays in Postgres', {
      workspaceId,
      rowId: id,
    });
    await drop(store, key);
    return null;
  }
  const [set] = await tx.execute<{ moved: boolean }>(sql`
    select transcripts_move_set(${id}::uuid, decode(${bytes.toString('base64')}, 'base64'),
                                ${blob}::uuid) as moved`);
  if (!set?.moved) {
    await drop(store, key);
    return null;
  }
  streak.errors = 0;
  return bytes.length;
}

/** Deletes an object no row names. One whose delete fails is left to the transcripts sweep. */
async function drop(store: FileStore, key: string): Promise<void> {
  try {
    await store.delete(key);
  } catch (error) {
    // The name only: a store error's message can hold the key.
    log.warn('Could not delete a transcript object no row names', {
      name: error instanceof Error ? error.name : 'Error',
    });
  }
}
