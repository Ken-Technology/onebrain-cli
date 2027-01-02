// Session rows as tasks 16 to 18 leave them: the body in source_items.content_enc, in the
// transcripts store (content_enc empty, content_blob naming the object), or removed at its keep
// time. Inserted as the admin, the body sealed by encryptField as createSource seals it.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore, type KeyStore } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { encryptField } from '../../src/crypto/index.ts';
import { type SourceSummary, transcriptKey } from '../../src/transcripts/shared.ts';

/** A local transcripts store in a new temporary folder. */
export const transcriptStore = (): FileStore =>
  createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-transcripts-')));

export type BodyAt = 'column' | 'store' | 'removed';

/**
 * One session of `workspaceId`, its id `id` or a new one: in `folderId`, or private to `owner` when
 * it has no folder. Its sealed body goes to the column, to `store` under a new blob id, or nowhere
 * (removed). A removed row keeps content_bytes, the size its body had, as task 21 leaves it.
 */
export async function addSession(
  admin: Db,
  ctx: { keys: KeyStore },
  store: FileStore,
  opts: {
    workspaceId: string;
    text: string;
    at: BodyAt;
    folderId?: string | null;
    owner?: string | null;
    externalRef?: string | null;
    id?: string;
  },
): Promise<{ id: string; blob: string | null; sealed: Uint8Array }> {
  const id = opts.id ?? randomUUID();
  const sealed = await admin.transaction((tx) =>
    encryptField(tx, ctx, opts.workspaceId, 'source_items.content_enc', id, opts.text),
  );
  const blob = opts.at === 'store' ? randomUUID() : null;
  if (blob) await store.put(transcriptKey(opts.workspaceId, blob), sealed);
  const folderId = opts.folderId ?? null;
  await admin.execute(sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id,
                              external_ref, content_enc, content_blob, content_bytes,
                              content_removed_at, content_hash)
    values (${id}, ${opts.workspaceId}, 'session', ${folderId}, ${folderId ? null : (opts.owner ?? null)},
            ${opts.externalRef ?? null}, ${opts.at === 'column' ? Buffer.from(sealed) : null},
            ${blob}, ${opts.at === 'column' ? null : sealed.length},
            ${opts.at === 'removed' ? sql`now()` : null}, ${randomUUID()})`);
  return { id, blob, sealed };
}

/** Seals `summary` as the summary job stores it (JSON under source_items.summary_enc) and sets it. */
export async function setSummary(
  admin: Db,
  ctx: { keys: KeyStore },
  workspaceId: string,
  id: string,
  summary: SourceSummary,
): Promise<void> {
  const sealed = await admin.transaction((tx) =>
    encryptField(tx, ctx, workspaceId, 'source_items.summary_enc', id, JSON.stringify(summary)),
  );
  await admin.execute(
    sql`update source_items set summary_enc = ${Buffer.from(sealed)}, summary_at = now() where id = ${id}`,
  );
}
