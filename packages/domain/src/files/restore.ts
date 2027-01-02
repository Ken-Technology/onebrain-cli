import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, fileBlobs, fileVersions, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, desc, eq, isNull, lte, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { reviewsWrites } from '../access/write-policy.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/index.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { ORIGINAL_MEDIA_TYPES } from '../originals/sniff.ts';
import { releaseSkill } from '../skills/index.ts';
import { findNode, isPrivatePath, normalizePath } from '../tree/nodes.ts';
import { assertNotRoot, refuseAgentInReview } from '../tree/paths.ts';
import type { Ctx, File, NodeRow } from '../types.ts';
import { largeDeletionError, largeDeletionOf } from './guard.ts';
import { loadRefs, toFile } from './shape.ts';
import { byteSize } from './size.ts';
import { refuseUntrusted, storedBody, untrustedWrite } from './untrusted.ts';

/**
 * POST files/restore: writes an old version's body as a new version (change_kind 'restore'); the
 * old versions stay. Written the way putFile writes: lock the file, take the next number, insert
 * the version, update the node, release the skill, audit, and queue chunking after the commit.
 * A claim of a memory no longer live, at tier 6 (task 209) or moved out of the readers' reach that
 * the restored version held is the derived fix's to check again: the file's handled rows for it
 * are open again (task 167, restored_fix_rows). Under me/ no access is checked
 * (everything there is the caller's own) and no skill is released.
 * An agent, or anyone through MCP, is refused a restore that removes most of the file with 409
 * large_deletion (files/guard.ts), under me/ too; and one of a version that may hold such a claim,
 * its row handled or not, with 409 outdated before anything is written (task 191): a forgotten claim
 * never comes back into a file through an agent's restore, with the loop on or off. The original the restored version had comes
 * along, as a second file_blobs row for the same stored bytes. A board version brings back its
 * own save or nothing: one whose save was let go (by a later save or the nightly sweep), or that
 * was written as text only, is refused with 409 before anything is written (originalFor), and so
 * is a version of any file that had no original (written before its first kept upload, as text or
 * by an upload whose original was not kept), once the file has one. As
 * putFile does, a restore by anyone but a person in the web app that brings back text aimed at an
 * AI the current version does not have is refused with 422 untrusted_content (files/untrusted.ts,
 * D43), recorded after this transaction ends with nothing written. A key without the read scope
 * gets the restored file with an empty body: the restore is a write, the old text is a read.
 */
export async function restoreFile(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; version: number },
): Promise<File> {
  requireScope(caller, 'write');
  const path = normalizePath(input.path);
  assertNotRoot(path);
  requirePath(caller, path);
  const isPrivate = isPrivatePath(path);
  let written: { file: File; versionId: string } | null;
  try {
    written = await withPrincipal(ctx.db, caller, async (tx) => {
      const node = await findNode(tx, caller, path);
      if (!node) {
        throw await pathNotFound(tx, caller, path, 'Not found');
      }
      if (node.kind !== 'file') {
        throw new DomainError('invalid_request', 'Only a file has versions');
      }
      if (!isPrivate) {
        await assertCanWrite(tx, caller, node.id);
      }
      await refuseAgentInReview(tx, caller, node.id);
      // Holds the file until this transaction ends, as putFile does, so a write at the same
      // moment waits. A file deleted while this waited is gone.
      const locked: NodeRow[] = await tx
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, node.id), isNull(nodes.deletedAt)))
        .for('update');
      if (!locked[0]) {
        throw await pathNotFound(tx, caller, path, 'Not found');
      }
      const [old] = await tx
        .select()
        .from(fileVersions)
        .where(and(eq(fileVersions.nodeId, node.id), eq(fileVersions.version, input.version)));
      if (!old) {
        throw new DomainError('not_found', `Version ${input.version} does not exist`);
      }
      const had = await originalFor(tx, node.id, input.version);
      // Read before the insert: the body this restore writes. For an agent, or anyone through
      // MCP, a restore that removes most of the file is refused with 409 large_deletion
      // (files/guard.ts).
      const body = await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        'file_versions.body_enc',
        old.id,
        old.bodyEnc,
      );
      const current = locked[0].currentVersion ?? 0;
      if (
        untrustedWrite(caller, body) &&
        untrustedWrite(
          caller,
          body,
          await storedBody(tx, ctx, caller.workspaceId, node.id, current),
        )
      ) {
        return null;
      }
      if (reviewsWrites(caller)) {
        const shrink = await largeDeletionOf(tx, ctx, caller, node.id, current, body);
        if (shrink) throw largeDeletionError(path, shrink);
        const [back] = await tx.execute<{ reopens: boolean }>(
          sql`select restore_reopens_fixes(${node.id}::uuid, ${input.version}::int) as reopens`,
        );
        if (back?.reopens) {
          throw new DomainError(
            'outdated',
            `Version ${input.version} of ${path} may state again what a memory that was forgotten, corrected, marked untrusted or moved out of its readers' reach said. An agent or an AI client cannot restore it: write only what is still true.`,
            { path },
          );
        }
      }
      const version = current + 1;
      // A stored value is bound to its row, so the old body is sealed again for the new version's
      // id. The hash is keyed per workspace and carries over as it is.
      const versionId = randomUUID();
      const [row] = await tx
        .insert(fileVersions)
        .values({
          id: versionId,
          workspaceId: caller.workspaceId,
          nodeId: node.id,
          version,
          bodyEnc: await encryptField(
            tx,
            ctx,
            caller.workspaceId,
            'file_versions.body_enc',
            versionId,
            body,
          ),
          bodyHash: old.bodyHash,
          changeKind: 'restore',
          authorPrincipalId: caller.principalId,
          onBehalfOf: caller.ownerPrincipalId,
          via: caller.via,
          sizeBytes: byteSize(body),
        })
        .returning();
      const [updated] = await tx
        .update(nodes)
        .set({ currentVersion: version, updatedAt: new Date() })
        .where(eq(nodes.id, node.id))
        .returning();
      if (!row || !updated) {
        throw new Error('The restored version or its file came back empty');
      }
      if (!isPrivate) {
        await releaseSkill(tx, ctx, caller, updated); // a SKILL.md under me/ is a plain private file
      }
      // The old body may say again what a memory no longer live said, which the derived fix took
      // out: its handled rows on the file are open again, so the next fixDerived tick checks the
      // restored text (S-tier D17, task 167; packages/db/sql/312-stier-restore-reopens-fixes.sql).
      await tx.execute(sql`select reopen_restored_fixes(${node.id}::uuid, ${input.version}::int)`);
      const refs = await loadRefs(tx, [
        row.authorPrincipalId,
        ...(row.onBehalfOf ? [row.onBehalfOf] : []),
      ]);
      // The original the restored version had comes along: a second row for the new version that
      // points at the same stored bytes. Nothing on disk is copied.
      if (had) {
        await tx.insert(fileBlobs).values({
          id: randomUUID(),
          workspaceId: caller.workspaceId,
          nodeId: node.id,
          version,
          mediaType: had.mediaType,
          sizeBytes: had.sizeBytes,
          bytesHash: had.bytesHash,
          storeKey: had.storeKey,
          createdBy: caller.principalId,
        });
      }
      // Without one the file never had an original: originalFor refused any other restore.
      const original = had ? { version, mediaType: had.mediaType, sizeBytes: had.sizeBytes } : null;
      await recordAudit(tx, caller, {
        action: 'file.restore',
        resourceKind: 'file',
        resourceId: node.id,
        detail: { version, restoredFrom: input.version },
      });
      // A key that may write and not read gets the file without its text: it did not send it, and
      // GET files refuses it (DEV-38181). The restore is written all the same.
      const shown = caller.scopes.includes('read') ? body : '';
      return { file: toFile(updated, row, shown, refs, original), versionId: row.id };
    });
  } catch (error) {
    // A version written by a path that does not lock the file (accepting an improvement): the only
    // unique violation that means "the file changed", as in putFile. Any other stays a 500.
    const constraint = (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;
    if (pgErrorCode(error) === '23505' && constraint === 'file_versions_unique') {
      const now = await withPrincipal(ctx.db, caller, (tx) => findNode(tx, caller, path));
      throw new DomainError('conflict', 'The file changed while it was being restored', {
        currentVersion: now?.currentVersion ?? 0,
      });
    }
    throw error;
  }
  if (!written) return refuseUntrusted(ctx, caller, path);
  try {
    // After the commit, so the worker never looks for a version that is not there yet.
    await enqueueChunk(ctx, {
      workspaceId: caller.workspaceId,
      ownerKind: 'file_version',
      ownerId: written.versionId,
    });
  } catch (error) {
    log.warn('Could not queue chunking', { name: (error as Error).name });
  }
  return written.file;
}

/** The 409 a restore of a board version gets when that version's own save is not kept. */
export const BOARD_NOT_KEPT =
  "This version of the board was not kept, so it cannot be restored. One Brain keeps a board's last save of each minute for an hour, of each hour for 7 days, and its newest save after that.";

/**
 * The 409 a restore of a version that had no original gets once the file has one: a version
 * written before its first kept upload, as text or by an upload whose original was not kept.
 */
export const TEXT_ONLY_NOT_RESTORED =
  'This version had no original, only its text, so it cannot be restored now that the file has one: it would show the newest upload beside that text. Copy the text you need instead.';

/**
 * The file_blobs row a restore of `version` copies, or null when the version has no original.
 * A PDF, Word or Excel file keeps one original over many text versions: the newest row at or
 * before the version, as getOriginal reads it. A board writes a row at every save, and a later save
 * and the nightly sweep let old saves go (105-originals-sweep.sql), so the newest row at
 * or before a board version may be another save's drawing: a board version brings back its own
 * row or nothing, and with none the restore is refused before anything is written. A version with
 * no original of a file that has one now (written before its first kept upload, as text or by an
 * upload whose original was not kept) is refused the same way: the version it would write reads
 * the newest original, as every version after an upload does.
 */
async function originalFor(tx: Tx, nodeId: string, version: number) {
  const [newest] = await tx
    .select({ mediaType: fileBlobs.mediaType })
    .from(fileBlobs)
    .where(eq(fileBlobs.nodeId, nodeId))
    .orderBy(desc(fileBlobs.version))
    .limit(1);
  const board = newest?.mediaType === ORIGINAL_MEDIA_TYPES.board;
  const [row] = await tx
    .select()
    .from(fileBlobs)
    .where(
      and(
        eq(fileBlobs.nodeId, nodeId),
        board ? eq(fileBlobs.version, version) : lte(fileBlobs.version, version),
      ),
    )
    .orderBy(desc(fileBlobs.version))
    .limit(1);
  if (newest && !row) {
    throw new DomainError('conflict', board ? BOARD_NOT_KEPT : TEXT_ONLY_NOT_RESTORED);
  }
  return row ?? null;
}
