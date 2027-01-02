import { log } from '@onebrain/core';
import { type Caller, improvements, withPrincipal } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/index.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { loadOriginal, loadRefs, toFile } from '../files/shape.ts';
import { assertFileSize } from '../files/size.ts';
import { requirePerson } from '../identity/roles.ts';
import { assertEvidenceAllowed } from '../loop/hooks/evidence-check.ts';
import { acceptPrivate } from '../loop/hooks/private-accept.ts';
import { settleImprovement } from '../loop/hooks/settle.ts';
import { redact } from '../redaction/index.ts';
import { releaseSkill } from '../skills/index.ts';
import type { Ctx, File, Improvement } from '../types.ts';
import { mayDecide, notReviewer, requireReviewer, reviewersOf } from './policy.ts';
import { isUuid, loadImprovements } from './shape.ts';
import { writeImprovementVersion } from './version.ts';

/** A private proposal that accepting only shares goes to the reviewers as the loop drafted it. */
const SHARE_AS_PROPOSED =
  "This change goes to the folder's reviewers as the loop proposed it. Accept it without your edit to share it.";

/**
 * POST improvements/{id}/accept: a person turns a pending improvement into a version, optionally
 * edited. `file` is null when the proposal was private to its owner and accepting it only shared
 * it (loop/hooks/private-accept.ts): in a review folder, where its owner cannot write the file, or
 * where the folder's reviewers decide and its owner is not one of them. With an edited body that
 * case is refused instead (400 invalid_request) and nothing is shared. Under a folder with
 * reviewers only they or a workspace admin accept: 403 not_reviewer for any other writer.
 */
export async function acceptImprovement(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; body?: string },
): Promise<{ improvement: Improvement; file: File | null }> {
  requireScope(caller, 'write');
  requirePerson(caller);
  requireReviewer(caller);
  if (input.body !== undefined) assertFileSize(ctx, input.body); // a reviewer's edited body
  const edited = input.body === undefined ? null : redact(input.body);
  const result = await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing improvement decrypts nothing
    if (!isUuid(input.id)) throw idNotFound('No such improvement');
    const [found] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${input.id}`, 1);
    if (!found) throw idNotFound('No such improvement');
    // A person who asked someone else to review this (asked_by) may not accept it themselves, an
    // admin included. Before the hook below, which writes. Their own MCP write into a review folder
    // is not an ask (asked_by is null), so they may accept that one.
    if (found.improvement.askedBy?.id === caller.principalId) {
      throw new DomainError('forbidden', 'You asked for this review, so someone else accepts it', {
        reason: 'own_proposal',
      });
    }
    // Who reviews this file: the reviewers of the nearest folder at or above it that has any
    // (policy.ts). Read here, before the hook, whose audit event is its last statement.
    const reviewers = (await reviewersOf(tx, [found.nodeId])).get(found.nodeId);
    // Sent with every answer: reviewersFrom set with no people means only an admin decides.
    const shown = {
      reviewers: reviewers?.people ?? [],
      reviewersFrom: reviewers?.folderPath ?? null,
    };
    const allowed = mayDecide(caller, reviewers);
    // Only a caller the reviewers shut out needs to know whether the proposal is private to them.
    const [mine] = allowed
      ? []
      : await tx.execute<{ private_to: string | null }>(
          sql`select private_to from improvements where id = ${input.id}`,
        );
    // A proposal private to its owner goes to the hook first, which shares it. In a direct folder
    // where its owner may write the file, the hook answers null and the accept goes on below, as
    // that person; otherwise the shared proposal stays pending for the file's reviewers and is
    // returned as it is. Its owner may not be able to write the file, so this comes before the
    // path and write checks; the hook makes its own. What the hook answers is returned with the
    // file's reviewers added (packages/domain/test/loop/hooks.test.ts holds core to that). The
    // shared proposal keeps the loop's text, so an edited body is refused: the throw rolls back the
    // share and its audit event, and the proposal stays private, pending and its owner's.
    // A body equal to the drafted text edits nothing: it shares as a request with no body does.
    const editsDraft = async () =>
      input.body !== undefined &&
      input.body !==
        (await decryptField(
          tx,
          ctx,
          caller.workspaceId,
          'improvements.new_body_enc',
          found.improvement.id,
          found.newBodyEnc,
        ));
    const early = await acceptPrivate(tx, ctx, caller, found);
    if (early) {
      if (await editsDraft()) throw new DomainError('invalid_request', SHARE_AS_PROPOSED);
      return { improvement: { ...early, ...shown }, file: null, versionId: null };
    }
    // The hook shared a private proposal and left the rest to this function: its owner may write
    // the file and the folder is direct. They are not one of the folder's reviewers, so it stops
    // here, shared and pending for them, as it would in a review folder. Without an edit, no
    // refusal: that would undo the share. With one, it is refused as above, and everything rolls
    // back with it, the share included.
    if (mine?.private_to) {
      if (await editsDraft()) throw new DomainError('invalid_request', SHARE_AS_PROPOSED);
      return {
        improvement: { ...found.improvement, private: false, ...shown }, // loaded before the share
        file: null,
        versionId: null,
      };
    }
    requirePath(caller, found.improvement.path);
    await assertCanWrite(tx, caller, found.nodeId);
    // With reviewers on the folder: one of them, or a workspace admin. Any other writer is refused.
    if (!allowed) throw notReviewer('accept');
    if (found.improvement.status !== 'pending') {
      throw new DomainError('invalid_request', `The improvement is ${found.improvement.status}`);
    }
    // As put.ts locks: a file deleted while this waited is gone, so 404.
    const [node] = await tx.execute<{ current_version: number | null }>(
      sql`select current_version from nodes where id = ${found.nodeId} and deleted_at is null for update`,
    );
    if (!node) throw new DomainError('not_found', 'No such file');
    const current = Number(node.current_version ?? 0);
    if (current !== found.improvement.baseVersion) {
      throw new DomainError('conflict', 'The file changed after this improvement was proposed', {
        currentVersion: current,
      });
    }
    // For a loop proposal: every memory it draws on is still live and every reader of the file may
    // still read it, or 409 outdated or evidence_restricted and nothing is written
    // (loop/hooks/evidence-check.ts).
    await assertEvidenceAllowed(tx, {
      id: input.id,
      nodeId: found.nodeId,
      proposedBy: found.proposedById,
    });
    const body =
      edited?.text ??
      (await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        'improvements.new_body_enc',
        found.improvement.id,
        found.newBodyEnc,
      ));
    const { node: fileNode, version } = await writeImprovementVersion(
      tx,
      ctx,
      caller,
      found,
      current + 1,
      body,
    );
    // Only while it is still pending: the status above was read before the node's lock, and the
    // tick's supersede (loop/tick/lifecycle.ts) may have decided it while this waited for that
    // lock. Then 409, and the version written above is rolled back with the rest.
    const decided = await tx
      .update(improvements)
      .set({ status: 'accepted', decidedBy: caller.principalId, decidedAt: new Date() })
      .where(and(eq(improvements.id, input.id), eq(improvements.status, 'pending')))
      .returning({ id: improvements.id });
    if (decided.length === 0) {
      throw new DomainError('conflict', 'The improvement was decided while this ran');
    }
    // For a loop proposal: its cited memories become accepted (loop/hooks/settle.ts).
    await settleImprovement(tx, input.id, 'accepted');
    if (fileNode.visibility !== 'private') {
      await releaseSkill(tx, ctx, caller, fileNode); // a SKILL.md under me/ is a plain private file
    }
    const refs = await loadRefs(tx, [
      version.authorPrincipalId,
      ...(version.onBehalfOf ? [version.onBehalfOf] : []),
    ]);
    // The version holds text only: the file's original is the newest upload at or below it.
    const original = await loadOriginal(tx, fileNode.id, version.version);
    const [after] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${input.id}`, 1);
    const redacted =
      edited && Object.keys(edited.found).length > 0 ? { redacted: edited.found } : {};
    await recordAudit(tx, caller, {
      action: 'improvement.accept',
      resourceKind: 'improvement',
      resourceId: input.id,
      detail: {
        nodeId: found.nodeId,
        version: version.version,
        edited: edited !== null,
        ...redacted,
      },
    });
    return {
      improvement: { ...(after as NonNullable<typeof after>).improvement, ...shown },
      file: toFile(fileNode, version, body, refs, original),
      versionId: version.id,
    };
  });
  if (result.versionId) {
    try {
      await enqueueChunk(ctx, {
        workspaceId: caller.workspaceId,
        ownerKind: 'file_version',
        ownerId: result.versionId,
      });
    } catch (error) {
      // Committed; task 12's sweep chunks a version that has no chunks.
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
  return { improvement: result.improvement, file: result.file };
}
