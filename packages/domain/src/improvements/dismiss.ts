import { type Caller, improvements, withPrincipal } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { dismissPrivate } from '../loop/hooks/private-accept.ts';
import { settleImprovement } from '../loop/hooks/settle.ts';
import type { Ctx, Improvement } from '../types.ts';
import { mayDecide, notReviewer, reviewersOf } from './policy.ts';
import { isUuid, loadImprovements } from './shape.ts';

/**
 * POST improvements/{id}/dismiss. Core stores no reason: it is accepted and dropped. Under a
 * folder with reviewers only they, a workspace admin or the person who asked dismiss: 403
 * not_reviewer for any other writer.
 */
export async function dismissImprovement(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; reason?: string },
): Promise<Improvement> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Dismissing decrypts nothing, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    if (!isUuid(input.id)) throw idNotFound('No such improvement');
    const [found] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${input.id}`, 1);
    if (!found) throw idNotFound('No such improvement');
    // Who reviews this file: the reviewers of the nearest folder at or above it that has any
    // (policy.ts). When there are some: one of them, an admin, or the person who asked, withdrawing.
    // Read before the hook, whose audit event is its last statement, and sent with every answer:
    // reviewersFrom set with no people means only an admin decides.
    const reviewers = (await reviewersOf(tx, [found.nodeId])).get(found.nodeId);
    const shown = {
      reviewers: reviewers?.people ?? [],
      reviewersFrom: reviewers?.folderPath ?? null,
    };
    // A proposal private to its owner is dismissed by the hook: its owner may only read the file.
    // What the hook answers is returned with the file's reviewers added.
    const early = await dismissPrivate(tx, ctx, caller, found);
    if (early) return { ...early, ...shown };
    requirePath(caller, found.improvement.path);
    await assertCanWrite(tx, caller, found.nodeId);
    if (!mayDecide(caller, reviewers, found.improvement.askedBy?.id)) throw notReviewer('dismiss');
    if (found.improvement.status !== 'pending') {
      throw new DomainError('invalid_request', `The improvement is ${found.improvement.status}`);
    }
    // The file first, then the proposal, as core's accept and the loop's supersede lock them: the
    // empty file a dismissed create leaves is removed below, under the same lock. Only while it is
    // still pending: the tick may have superseded it since the read above. Then 409.
    await tx.execute(sql`select id from nodes where id = ${found.nodeId} for update`);
    const decided = await tx
      .update(improvements)
      .set({ status: 'dismissed', decidedBy: caller.principalId, decidedAt: new Date() })
      .where(and(eq(improvements.id, input.id), eq(improvements.status, 'pending')))
      .returning({ id: improvements.id });
    if (decided.length === 0) {
      throw new DomainError('conflict', 'The improvement was decided while this ran');
    }
    // For a loop proposal: its cited memories go back to considered (loop/hooks/settle.ts).
    await settleImprovement(tx, input.id, 'dismissed');
    const [after] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${input.id}`, 1);
    // A proposal to create a file made its node at version 0. With no proposal left pending or
    // deferred the node goes too, so a dismissed create leaves no empty file in the tree. Last,
    // because row-level security hides an improvement whose node is deleted.
    const removed = await tx.execute(sql`
      update nodes set deleted_at = now()
       where id = ${found.nodeId} and workspace_id = ${caller.workspaceId} and deleted_at is null
         and kind = 'file' and coalesce(current_version, 0) = 0
         and not exists (select 1 from improvements
                          where node_id = ${found.nodeId} and status in ('pending', 'deferred'))
      returning id`);
    await recordAudit(tx, caller, {
      action: 'improvement.dismiss',
      resourceKind: 'improvement',
      resourceId: input.id,
      detail: { nodeId: found.nodeId, ...(removed.length > 0 ? { removedEmptyFile: true } : {}) },
    });
    return { ...(after as NonNullable<typeof after>).improvement, ...shown };
  });
}
