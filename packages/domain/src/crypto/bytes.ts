import { hkdfSync, subtle } from 'node:crypto';
import { log } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import type { Ctx } from '../types.ts';
import { openV1, sealV1, v1Fault } from './aes.ts';
import { aadV1, dataKey, IntegrityError, type IntegrityReason } from './fields.ts';

type Keys = Pick<Ctx, 'keys'>;
// Not a column: the bytes are a file in the file store (ctx.files). The name binds a sealed
// original apart from every *_enc column, so neither opens as the other.
const BYTES = 'file_blobs.bytes';

/**
 * Seals one original for the file store: format v1, bound to the workspace and to `blobId`, the uuid in the
 * store key '<workspace id>/<blob id>'. 31 bytes longer than `bytes`. 423 key_revoked when the workspace key
 * is not active.
 */
export async function encryptBytes(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  blobId: string,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const aad = aadV1(workspaceId, BYTES, blobId);
  const key = await dataKey(tx, ctx, workspaceId);
  try {
    return sealV1(key, bytes, aad);
  } finally {
    key.fill(0);
  }
}

/**
 * `blobId` is the uuid in the store key the value was read from: two file_blobs rows may share one key (a
 * text restore), so it is not always the row's own id. A value sealed for another workspace or blob id, a
 * field's value, or a changed byte throws IntegrityError (500, never a reason shown) and logs ids only.
 */
export async function decryptBytes(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  blobId: string,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  const aad = aadV1(workspaceId, BYTES, blobId);
  const key = await dataKey(tx, ctx, workspaceId);
  try {
    const fault = v1Fault(sealed);
    if (fault === null) {
      try {
        return openV1(key, sealed, aad);
      } catch {
        // The tag did not match: reported below.
      }
    }
    const reason: IntegrityReason = fault ?? 'bad_tag';
    log.error('A stored value failed its integrity check', {
      workspaceId,
      column: BYTES,
      rowId: blobId,
      reason,
    });
    throw new IntegrityError(reason);
  } finally {
    key.fill(0);
  }
}

/**
 * HMAC-SHA256 for file_blobs.bytes_hash, under its own HKDF derivation: equal bytes hash equal within one
 * workspace only, and never equal to a hashField of the same text.
 */
export async function hashBytes(
  tx: Tx,
  ctx: Keys,
  workspaceId: string,
  bytes: Uint8Array,
): Promise<string> {
  const key = await dataKey(tx, ctx, workspaceId);
  try {
    const hashKey = await subtle.importKey(
      'raw',
      hkdfSync('sha256', key, Buffer.alloc(0), 'onebrain:hashBytes:v1', 32),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const digest = await subtle.sign('HMAC', hashKey, bytes);
    return Buffer.from(digest).toString('hex');
  } finally {
    key.fill(0);
  }
}
