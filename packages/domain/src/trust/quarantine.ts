import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

const listOf = (values: string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/**
 * Whether any of these memories of `workspaceId` is in quarantine (S-tier D7): tier 6, untrusted
 * content. The gate drops a change that cites one before any verifier call. Runs in the caller's
 * transaction and names the workspace itself, so it holds without row-level security too; a memory
 * it cannot see counts as not there.
 */
export async function quarantined(
  tx: Tx,
  workspaceId: string,
  memoryIds: string[],
): Promise<boolean> {
  if (memoryIds.length === 0) return false;
  const [row] = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from memories
       where workspace_id = ${workspaceId} and id in (${listOf([...new Set(memoryIds)])})
         and source_tier = 6
    ) as found`);
  return row?.found === true;
}
