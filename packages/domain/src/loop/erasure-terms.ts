import type { Db, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { holdsTerm, termPattern } from '../erasure/match.ts';
import type { LoopDeps } from '../types.ts';

/**
 * Whether one of `texts` holds the term of an erasure of the workspace that has not ended (queued
 * or running), matched as the erasure job matches (termPattern, holdsTerm). A loop write made from
 * what the model read before the erasure's pass went by would keep the term: the dream time step's
 * rewrite (dream/steps/time.ts), and a proposal and its apply (loop/propose/create.ts and
 * direct.ts, task 200), whose text may copy the term from a file version the file pass has masked
 * since. loop_erasure_terms (sql/312-stier-erasure-terms.sql) holds those erasures' rows for share
 * until the transaction ends, and the erasure's end takes its row for update, so none ends between
 * this check and the commit. Call it after the write's own locks (the node, the memory).
 */
export async function holdsErasedTerm(
  tx: Tx,
  deps: Pick<LoopDeps, 'keys'>,
  workspaceId: string,
  texts: string[],
): Promise<boolean> {
  const rows = await tx.execute<{ id: string; term_enc: Uint8Array }>(
    sql`select id, term_enc from loop_erasure_terms()`,
  );
  for (const row of rows) {
    const term = await decryptField(
      tx,
      deps,
      workspaceId,
      'erasures.term_enc',
      row.id,
      row.term_enc,
    );
    const pattern = termPattern(term);
    if (texts.some((text) => holdsTerm(text, pattern))) return true;
  }
  return false;
}

/**
 * Whether an erasure of the workspace ended after `since`, the database's time before a loop draft
 * (task 204) or the dream time step (task 207) read what its model was shown (databaseNow). An
 * ended erasure's term is gone, so holdsErasedTerm no longer sees it, and the model may have copied
 * it from text the erasure masked after the read. loop_erasure_ended_since (sql/319-stier-erasure-
 * ended-since.sql). Call it after holdsErasedTerm: an erasure that check holds for share cannot end
 * before the commit.
 */
export async function erasureEndedSince(tx: Tx, since: string): Promise<boolean> {
  const [row] = await tx.execute<{ ended: boolean }>(
    sql`select loop_erasure_ended_since(${since}::timestamptz) as ended`,
  );
  return row?.ended === true;
}

/**
 * The database's time now, as text it reads back exactly: a loop draft's `readAt`, taken before
 * its read (runDraft, and the batch job's submit), and the dream time step's (rewriteTimeBound),
 * with the clock erasures end by (tasks 204 and 207).
 */
export async function databaseNow(db: Db): Promise<string> {
  const [row] = await db.execute<{ at: string }>(sql`select now()::text as at`);
  return (row as { at: string }).at;
}
