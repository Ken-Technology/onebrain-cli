// Task 33 (cloud, DEV-20381): the worker's start says when active workspace keys have no recovery
// copy, where the keys are in a cloud key service. Before, only a rewrap run said so.
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';

const FIRST = '00000000-0000-0000-0000-000000000000';

/**
 * How many active workspace keys have no recovery copy. Reads as the worker, one workspace at a time, each
 * key row in a transaction of its own under its policy. Reads ids and a flag, never a key.
 */
export async function keysWithoutRecoveryCopy(db: Db): Promise<number> {
  let count = 0;
  for (let after = FIRST; ; ) {
    const [next] = await db.execute<{ id: string | null }>(
      sql`select recompress_next_workspace(${after}::uuid) as id`,
    );
    const workspaceId = next?.id;
    if (!workspaceId) return count;
    const [key] = await withWorkspaceWorker(db, workspaceId, (tx) =>
      tx.execute<{ bare: boolean }>(sql`
        select recovery_wrapped_key is null as bare from workspace_keys
         where workspace_id = ${workspaceId} and state = 'active'`),
    );
    if (key?.bare) count += 1;
    after = workspaceId;
  }
}
