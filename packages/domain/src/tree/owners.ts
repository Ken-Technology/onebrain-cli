import { log } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { enqueueChunk, enqueueChunks } from '../chunks/index.ts';
import type { Ctx, NodeRow } from '../types.ts';

/** What has chunks of its own: a version of a file, or a memory. */
type Owner = { ownerKind: 'file_version' | 'memory'; ownerId: string };

/** Owners whose chunk jobs a folder's delete or restore queues in one insert. */
const PAGE = 1_000;

/** The live chunk owners at and under a node: files' current versions and folders' live memories. */
export async function liveOwners(
  tx: Tx,
  workspaceId: string,
  node: Pick<NodeRow, 'id' | 'kind'>,
): Promise<Owner[]> {
  const versions = await tx.execute<{ id: string }>(sql`
    select fv.id from nodes n
    join file_versions fv on fv.workspace_id = n.workspace_id and fv.node_id = n.id
                         and fv.version = n.current_version
    where n.workspace_id = ${workspaceId} and n.kind = 'file' and n.deleted_at is null
      and (n.id = ${node.id} or ${node.id}::uuid = any(n.ancestors))`);
  const memories =
    node.kind === 'file'
      ? []
      : await tx.execute<{ id: string }>(sql`
    select m.id from memories m
    join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
    where m.workspace_id = ${workspaceId} and n.deleted_at is null
      and (n.id = ${node.id} or ${node.id}::uuid = any(n.ancestors))
      and m.status in ('unreviewed', 'accepted')`);
  return [
    ...versions.map((row) => ({ ownerKind: 'file_version' as const, ownerId: row.id })),
    ...memories.map((row) => ({ ownerKind: 'memory' as const, ownerId: row.id })),
  ];
}

/**
 * After commit of a delete or restore: the worker drops or makes chunks. A file is one ordinary job; a
 * folder's owners go as bulk jobs of PAGE, behind other workspaces' writes. A failure is only logged:
 * rebuild-index drops orphan chunks (search already hides them) and the sweep queues restored ones.
 */
export async function queueOwners(
  ctx: Ctx,
  workspaceId: string,
  kind: NodeRow['kind'],
  owners: Owner[],
): Promise<void> {
  const jobs = owners.map((owner) => ({ workspaceId, ...owner }));
  let queued = 0;
  try {
    if (kind === 'file') {
      for (const job of jobs) {
        await enqueueChunk(ctx, job);
        queued += 1;
      }
    } else {
      for (; queued < jobs.length; queued += PAGE) {
        await enqueueChunks(ctx.queue, jobs.slice(queued, queued + PAGE));
      }
    }
  } catch (error) {
    log.warn('Could not queue chunking', {
      name: error instanceof Error ? error.name : 'Error',
      notQueued: jobs.length - queued,
    });
  }
}
