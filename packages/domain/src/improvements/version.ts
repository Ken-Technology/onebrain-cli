import { randomUUID } from 'node:crypto';
import { type Caller, fileVersions, nodes, type Tx } from '@onebrain/db';
import { eq } from 'drizzle-orm';
import { encryptField, hashField } from '../crypto/index.ts';
import { byteSize } from '../files/size.ts';
import type { Ctx, NodeRow } from '../types.ts';
import type { Loaded } from './shape.ts';

/** Writes the version an accepted improvement becomes and moves the node to it. The caller holds the node's lock. */
export async function writeImprovementVersion(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  found: Loaded,
  version: number,
  body: string,
): Promise<{ node: NodeRow; version: typeof fileVersions.$inferSelect }> {
  const versionId = randomUUID();
  const [inserted] = await tx
    .insert(fileVersions)
    .values({
      id: versionId,
      workspaceId: caller.workspaceId,
      nodeId: found.nodeId,
      version,
      bodyEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'file_versions.body_enc',
        versionId,
        body,
      ),
      bodyHash: await hashField(tx, ctx, caller.workspaceId, body),
      changeKind: 'improvement',
      authorPrincipalId: found.proposedById,
      onBehalfOf: found.proposerOwnerId,
      via: caller.via,
      improvementId: found.improvement.id,
      sizeBytes: byteSize(body),
    })
    .returning();
  const [node] = await tx
    .update(nodes)
    .set({ currentVersion: version, updatedAt: new Date() })
    .where(eq(nodes.id, found.nodeId))
    .returning();
  return { node: node as NodeRow, version: inserted as typeof fileVersions.$inferSelect };
}
