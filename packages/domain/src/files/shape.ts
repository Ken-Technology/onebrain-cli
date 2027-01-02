import { fileBlobs, type fileVersions, principals, type Tx } from '@onebrain/db';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import type { File, NodeRow, Original, Ref } from '../types.ts';

/** Display names for the principals a response names. One the caller cannot see comes back as 'unknown'. */
export async function loadRefs(tx: Tx, ids: string[]): Promise<Map<string, Ref>> {
  const unique = [...new Set(ids)];
  const rows = unique.length
    ? await tx
        .select({ id: principals.id, displayName: principals.displayName })
        .from(principals)
        .where(inArray(principals.id, unique))
    : [];
  const found = new Map(rows.map((row) => [row.id, row]));
  return new Map(unique.map((id) => [id, found.get(id) ?? { id, displayName: 'unknown' }]));
}

/**
 * The newest file_blobs row at or before `version`, as a text write keeps the older original. Null without
 * one.
 */
export async function loadOriginal(
  tx: Tx,
  nodeId: string,
  version: number,
): Promise<Original | null> {
  const [row] = await tx
    .select({
      version: fileBlobs.version,
      mediaType: fileBlobs.mediaType,
      sizeBytes: fileBlobs.sizeBytes,
    })
    .from(fileBlobs)
    .where(and(eq(fileBlobs.nodeId, nodeId), lte(fileBlobs.version, version)))
    .orderBy(desc(fileBlobs.version))
    .limit(1);
  return row ?? null;
}

/**
 * The File a route returns. `refs` holds the version's author and on-behalf-of; `original` is loadOriginal's,
 * or null if not loaded.
 */
export function toFile(
  node: NodeRow,
  version: typeof fileVersions.$inferSelect,
  body: string,
  refs: Map<string, Ref>,
  original: Original | null = null,
): File {
  const ref = (id: string): Ref => refs.get(id) ?? { id, displayName: 'unknown' };
  return {
    id: node.id,
    path: node.path,
    version: version.version,
    body,
    visibility: node.visibility,
    changeKind: version.changeKind,
    author: ref(version.authorPrincipalId),
    onBehalfOf: version.onBehalfOf ? ref(version.onBehalfOf) : null,
    updatedAt: version.createdAt.toISOString(),
    sizeBytes: version.sizeBytes ?? null, // null for a version written before sizes were stored
    original,
  };
}
