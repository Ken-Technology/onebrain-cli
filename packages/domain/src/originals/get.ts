import { log } from '@onebrain/core';
import { type Caller, fileBlobs, fileVersions, withPrincipal } from '@onebrain/db';
import { and, desc, eq, lte } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptBytes } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx } from '../types.ts';
import { blobIdOf } from './blobs.ts';

const noOriginal = () => new DomainError('not_found', 'This file has no original');

/**
 * GET files/original: the uploaded bytes and file name. Anyone who reads the file, exactly as getFile; others
 * get the missing-file answer. The newest original at or before the version. 404 without one, when the bytes
 * are gone, or with no store. A revoked workspace key is 423.
 *
 * No media type: always octet-stream attachment, as the API serves the web app's origin and uploaded bytes
 * must not render. Opened with the blob id in the key. A value that does not open throws a 500 showing
 * nothing. Nothing logs paths or bytes.
 */
export async function getOriginal(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; version?: number },
): Promise<{ bytes: Uint8Array; name: string }> {
  requireScope(caller, 'read');
  const store = ctx.files;
  if (!store) {
    throw new DomainError('not_found', 'No such file');
  }
  const path = normalizePath(input.path);
  requirePath(caller, path);

  return withPrincipal(ctx.db, caller, async (tx) => {
    const missing = () => pathNotFound(tx, caller, path, 'No such file');
    const node = await findNode(tx, caller, path);
    if (node?.kind !== 'file' || !node.currentVersion) {
      throw await missing();
    }
    // Before anything can answer "no original": a revoked workspace answers as getFile does.
    await assertKeyActive(tx, caller.workspaceId);
    const wanted = input.version ?? node.currentVersion;
    const [version] = await tx
      .select({ id: fileVersions.id })
      .from(fileVersions)
      .where(and(eq(fileVersions.nodeId, node.id), eq(fileVersions.version, wanted)));
    if (!version) {
      throw await missing();
    }
    const [row] = await tx
      .select({
        version: fileBlobs.version,
        sizeBytes: fileBlobs.sizeBytes,
        storeKey: fileBlobs.storeKey,
      })
      .from(fileBlobs)
      .where(and(eq(fileBlobs.nodeId, node.id), lte(fileBlobs.version, wanted)))
      .orderBy(desc(fileBlobs.version))
      .limit(1);
    if (!row) {
      throw noOriginal();
    }
    const blobId = blobIdOf(row.storeKey);
    const sealed = await store.get(row.storeKey);
    if (!sealed) {
      // A row without bytes: a backup restore without originals, or an old board save let go between reads.
      // Never the current save (originals_board_save_goes).
      log.error('An original is missing from the store', {
        workspaceId: caller.workspaceId,
        blobId,
      });
      throw noOriginal();
    }
    const bytes = await decryptBytes(tx, ctx, caller.workspaceId, blobId, sealed);
    await recordAudit(tx, caller, {
      action: 'file.original.read',
      resourceKind: 'file',
      resourceId: node.id,
      detail: { version: row.version, sizeBytes: row.sizeBytes },
    });
    return { bytes, name: node.name };
  });
}
