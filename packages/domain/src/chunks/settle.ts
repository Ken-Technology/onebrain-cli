import { sql } from 'drizzle-orm';
import type { WorkerDeps } from '../types.ts';

/**
 * Merges the words of new chunks from the lists beside the indexes of words into the indexes
 * (words_settle, packages/db/sql/443-recall-stems-over.sql) and answers how many pages the lists had. Every
 * scan of such an index reads its list whole, and a recall scans once for each stem of its prompt.
 */
export async function settleWords(deps: Pick<WorkerDeps, 'db'>): Promise<number> {
  const [row] = await deps.db.execute<{ pages: string }>(sql`select words_settle() as pages`);
  return Number(row?.pages ?? 0);
}
