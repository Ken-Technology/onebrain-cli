import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../types.ts';
import { recordUse } from './record.ts';

/**
 * Records that an applied change cites these memories (D21 `cited`): one event per memory, as the
 * agent that applied it, in the workspace of the loop transaction (withLoop set it). Call it in
 * that transaction, before its audit event. No memory records nothing.
 */
export async function recordCited(
  tx: Tx,
  _deps: LoopDeps,
  agentId: string,
  memoryIds: string[],
): Promise<void> {
  if (memoryIds.length === 0) return;
  const [row] = await tx.execute<{ id: string | null }>(sql`select app_workspace_id() as id`);
  if (!row?.id) throw new Error('recordCited runs inside withLoop');
  await recordUse(
    tx,
    { workspaceId: row.id, principalId: agentId },
    memoryIds.map((id) => ({ kind: 'memory' as const, id, event: 'cited' as const })),
  );
}
