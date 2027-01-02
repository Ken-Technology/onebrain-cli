import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/** Where an original's bytes live in ctx.files: '<workspace id>/<blob id>'. */
export const storeKey = (workspaceId: string, blobId: string): string => `${workspaceId}/${blobId}`;

/**
 * The blob id a stored value was sealed for: the key after the slash. A restore copies rows with new ids and
 * the same key, so always open with this.
 */
export const blobIdOf = (key: string): string => key.slice(key.indexOf('/') + 1);

/**
 * Original bytes the workspace holds, each stored value once (workspace_original_bytes), a definer so hidden
 * and deleted files count. Two concurrent uploads can exceed the cap by two files: accepted.
 */
export async function workspaceOriginalBytes(tx: Tx): Promise<number> {
  // postgres.js returns a bigint as a string.
  const [row] = await tx.execute<{ bytes: string }>(
    sql`select workspace_original_bytes() as bytes`,
  );
  return Number(row?.bytes ?? 0);
}
