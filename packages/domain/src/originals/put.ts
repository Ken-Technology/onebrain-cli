import { randomUUID } from 'node:crypto';
import { FileStoreFullError } from '@onebrain/core';
import { type Caller, fileBlobs } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptBytes, hashBytes } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { writeFileVersion } from '../files/put.ts';
import { assertFileSize } from '../files/size.ts';
import { redactAsync } from '../redaction/async.ts';
import type { Redacted } from '../redaction/index.ts';
import { skillIdAbove } from '../skills/index.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { Ctx, File } from '../types.ts';
import { storeKey, workspaceOriginalBytes } from './blobs.ts';
import { BOARD_MAX_BYTES, kindOfPath, ORIGINAL_MEDIA_TYPES, sniffOriginal } from './sniff.ts';

type Input = { path: string; baseVersion: number; body: string; file: Uint8Array };

const MAX_UPLOADS = 2; // at once, in this process: each holds about three copies of the file
let uploads = 0;

const refuse = (reason: string, message: string) =>
  new DomainError('invalid_request', message, { reason });
const tooLarge = (reason: string, message: string, extra: Record<string, number>) =>
  new DomainError('file_too_large', message, { reason, ...extra });

/**
 * PUT files/original: a new version from uploaded bytes (pdf, docx, xlsx, board) and their text. A person
 * only, app or CLI. 404 with no store. Refused before database or disk: wrong extension, over limits, bytes
 * not of the named type (read from bytes), macro Office files. At most two uploads run at once; a third is busy.
 *
 * Text goes through writeFileVersion, so access, prefix and baseVersion answer as a text write. Inside, with
 * the file locked: a file in a skill folder, a full workspace and a full disk are refused; bytes sealed and stored,
 * version inserted and file.write recorded, then the file_blobs row and file.original.write.
 *
 * If redaction masked anything, the bytes hold it unmasked, so they are not kept (originalKept: false, reason
 * 'secrets'), except a board, kept with masked JSON (maskBoard) or refused. A board save prunes older saves
 * (originals_prune_board) and deletes their bytes after commit. A failed transaction leaves an orphan value
 * for the sweep.
 */
export async function putOriginal(ctx: Ctx, caller: Caller, input: Input): Promise<File> {
  requireScope(caller, 'write');
  if (caller.kind === 'agent' || caller.via === 'mcp') {
    throw new DomainError('forbidden', 'Only a person can upload a file, in the app');
  }
  const store = ctx.files;
  if (!store) {
    throw new DomainError('not_found', 'This server does not store originals');
  }
  const path = normalizePath(input.path);
  if (path === '') {
    throw new DomainError('invalid_request', 'A file needs a path');
  }
  const kind = kindOfPath(path);
  if (!kind) {
    throw refuse(
      'unsupported_type',
      'One Brain stores originals of pdf, docx, xlsx and board files',
    );
  }
  const sizeBytes = input.file.byteLength;
  const maxBytes =
    kind === 'board'
      ? Math.min(BOARD_MAX_BYTES, ctx.env.ORIGINAL_MAX_BYTES)
      : ctx.env.ORIGINAL_MAX_BYTES;
  if (sizeBytes > maxBytes) {
    throw tooLarge(
      'original',
      `The file is ${sizeBytes} bytes. The largest original this server stores is ${maxBytes} bytes.`,
      { sizeBytes, maxBytes, limit: maxBytes },
    );
  }
  // A multipart form sends each line break of a text field as \r\n: stored as \n, as JSON sends it.
  const body = input.body.replaceAll('\r\n', '\n');
  assertFileSize(ctx, body);
  const sniffed = sniffOriginal(kind, input.file);
  if (sniffed === 'macro') {
    throw refuse('macro', 'Files with macros are not stored');
  }
  if (sniffed !== 'ok') {
    throw refuse('type_mismatch', `The bytes are not a ${kind} file`);
  }

  if (uploads >= MAX_UPLOADS) {
    throw new DomainError(
      'busy',
      'Two uploads are already running. Send the request again in a second.',
      { retryAfterSeconds: 1 },
    );
  }
  uploads += 1; // no await between the check and the count
  try {
    const mediaType = ORIGINAL_MEDIA_TYPES[kind];
    const blobId = randomUUID();
    const key = storeKey(caller.workspaceId, blobId);
    let bytesHash = '';
    let freed: string[] = [];
    // Decided in beforeVersion, from what redaction masked in the text; read by afterVersion and the reply.
    let kept = true;
    let bytes = input.file; // what is sealed and stored: a board's masked JSON when maskBoard ran
    const written = await writeFileVersion(
      ctx,
      caller,
      { path, body, baseVersion: input.baseVersion },
      {
        // The caller may write here and holds the file's lock: only now is the disk touched.
        beforeVersion: async (tx, node, _version, found) => {
          if ((await skillIdAbove(tx, caller.workspaceId, node.id)) !== null) {
            throw refuse('in_skill', 'A skill holds text files only');
          }
          // D34: the text read from these bytes had something redacted, so the bytes hold it
          // unmasked. A board opens from its original, so its save is kept, masked the same way.
          const redacted = Object.keys(found).length > 0;
          kept = kind === 'board' || !redacted;
          if (!kept) return;
          if (redacted) bytes = await maskBoard(ctx, input.file, found);
          const stored = bytes.byteLength;
          const limit = ctx.env.ORIGINALS_WORKSPACE_MAX_BYTES;
          if ((await workspaceOriginalBytes(tx)) + stored > limit) {
            throw tooLarge('quota', 'This workspace has no room left for originals', {
              sizeBytes: stored,
              limit,
            });
          }
          const full = () =>
            tooLarge('storage_full', 'This server has no room left for originals', {
              sizeBytes: stored,
            });
          const free = await store.free();
          if (free !== null && free - stored < ctx.env.ORIGINALS_MIN_FREE_BYTES) {
            throw full();
          }
          const sealed = await encryptBytes(tx, ctx, caller.workspaceId, blobId, bytes);
          bytesHash = await hashBytes(tx, ctx, caller.workspaceId, bytes);
          try {
            await store.put(key, sealed);
          } catch (error) {
            // The store openOriginals builds refuses under the floor by itself.
            if (error instanceof FileStoreFullError) {
              throw full();
            }
            throw error;
          }
        },
        afterVersion: async (tx, node, version) => {
          if (!kept) return; // no bytes were put: no row, no prune, no file.original.write
          await tx.insert(fileBlobs).values({
            id: blobId,
            workspaceId: caller.workspaceId,
            nodeId: node.id,
            version,
            mediaType,
            sizeBytes: bytes.byteLength,
            bytesHash,
            storeKey: key,
            createdBy: caller.principalId,
          });
          if (kind === 'board') {
            // The board's own saves its rule no longer keeps (originals_prune_board,
            // 105-originals-sweep.sql), under the node's lock this save holds. Their bytes go
            // once this commits.
            const [thinned] = await tx.execute<{ freed: string[] }>(
              sql`select freed from originals_prune_board(${node.id}::uuid)`,
            );
            freed = thinned?.freed ?? [];
          }
          await recordAudit(tx, caller, {
            action: 'file.original.write',
            resourceKind: 'file',
            resourceId: node.id,
            detail: { version, mediaType, sizeBytes: bytes.byteLength },
          });
        },
      },
    );
    // Best effort, after the commit: a value left behind has no row, and the nightly sweep
    // deletes it once it is a day old. Nothing here logs.
    for (const key of freed) await store.delete(key).catch(() => {});
    if (!kept) {
      // original stays what writeFileVersion read: an older upload's, or null.
      return { ...written.file, originalKept: false, reason: 'secrets' };
    }
    return {
      ...written.file,
      original: { version: written.file.version, mediaType, sizeBytes: bytes.byteLength },
    };
  } finally {
    uploads -= 1;
  }
}

/**
 * A board's JSON with the text's redaction run over it (masks stay inside strings). Refused if no longer a
 * board, or a kind shows fewer masks than the text: a value found across two fields stands in no single
 * string. It compares counts only, so a board that also holds such a value outside its text (a frame's label)
 * can keep a split one. Runs on a worker thread past 50,000 characters.
 */
async function maskBoard(
  ctx: Ctx,
  file: Uint8Array,
  found: Redacted['found'],
): Promise<Uint8Array> {
  const masked = await redactAsync(new TextDecoder().decode(file), {
    workers: ctx.env.REDACTION_WORKERS,
  });
  const bytes = Buffer.from(masked.text, 'utf8');
  const short = Object.entries(found).some(
    ([kind, count]) => (masked.found[kind as keyof Redacted['found']] ?? 0) < (count ?? 0),
  );
  if (short || sniffOriginal('board', bytes) !== 'ok') {
    throw refuse(
      'secrets',
      'This board holds a secret or personal data One Brain cannot mask in it. Remove it from the board and save again.',
    );
  }
  return bytes;
}
