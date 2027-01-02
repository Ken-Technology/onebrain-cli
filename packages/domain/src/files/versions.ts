import { type Caller, fileVersions, withPrincipal } from '@onebrain/db';
import { desc, eq } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, FileVersion } from '../types.ts';
import { loadRefs } from './shape.ts';

/** GET files/versions: every version of a file, newest first. A folder or a skill has none: invalid_request. */
export async function listVersions(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<{ data: FileVersion[] }> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Nothing here is decrypted, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    const node = path === '' ? null : await findNode(tx, caller, path);
    if (!node) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    if (node.kind !== 'file') {
      throw new DomainError('invalid_request', 'Only a file has versions');
    }
    const rows = await tx
      .select({
        version: fileVersions.version,
        changeKind: fileVersions.changeKind,
        via: fileVersions.via,
        createdAt: fileVersions.createdAt,
        authorPrincipalId: fileVersions.authorPrincipalId,
        onBehalfOf: fileVersions.onBehalfOf,
        sizeBytes: fileVersions.sizeBytes,
        improvementId: fileVersions.improvementId,
      })
      .from(fileVersions)
      .where(eq(fileVersions.nodeId, node.id))
      .orderBy(desc(fileVersions.version));
    const refs = await loadRefs(
      tx,
      rows.flatMap((row) => [row.authorPrincipalId, ...(row.onBehalfOf ? [row.onBehalfOf] : [])]),
    );
    const ref = (id: string) => refs.get(id) ?? { id, displayName: 'unknown' };
    await recordAudit(tx, caller, {
      action: 'file.versions',
      resourceKind: 'file',
      resourceId: node.id,
      detail: { count: rows.length },
    });
    return {
      data: rows.map((row) => ({
        version: row.version,
        changeKind: row.changeKind,
        author: ref(row.authorPrincipalId),
        onBehalfOf: row.onBehalfOf ? ref(row.onBehalfOf) : null,
        via: row.via,
        createdAt: row.createdAt.toISOString(),
        sizeBytes: row.sizeBytes ?? null, // null for a version written before sizes were stored
        improvementId: row.improvementId ?? null,
      })),
    };
  });
}
