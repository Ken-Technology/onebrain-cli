import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { idNotFound } from '../access/hints.ts';
import { shownAccess } from '../access-rules/overrule.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { memoryEvidence } from '../loop/hooks/evidence.ts';
import type { Ctx, Feedback, Memory } from '../types.ts';
import { applyReadFeedback } from '../usage/feedback.ts';
import { withPrincipalAgain } from '../usage/lost.ts';
import { recordUse } from '../usage/record.ts';
import { memoryWhy } from '../why/memory.ts';
import { isUuid, loadMemory } from './shape.ts';

/**
 * GET memories/{id}. A memory the caller cannot see is not_found. A read is one use (none for the
 * operator's comparison run, M14); `feedback` is the caller's verdict on the memory it reads (D21).
 */
export async function getMemory(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; feedback?: Feedback['verdict'] },
): Promise<Memory> {
  requireScope(caller, 'read');
  // Again when the caller lost the memory before its read was written down: then it is a missing one.
  return withPrincipalAgain('memory', ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing memory decrypts nothing
    if (!isUuid(input.id)) {
      throw idNotFound('No such memory');
    }
    const memory = await loadMemory(tx, ctx, caller, input.id);
    if (!memory) {
      throw idNotFound('No such memory');
    }
    try {
      requirePath(caller, memory.folder ?? '');
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing memory, not a sign that one
      // exists (the leak pack, apps/api/test/acceptance/61-leaks.test.ts).
      if (error instanceof DomainError && error.code === 'insufficient_scope') {
        throw idNotFound('No such memory');
      }
      throw error;
    }
    // The quotes behind an extracted memory, for whoever may read the memory: it was just loaded
    // through visibleTo(caller) and the memories policy.
    const evidence = await memoryEvidence(tx, ctx, caller.workspaceId, memory.id);
    if (input.feedback) {
      await applyReadFeedback(tx, caller, {
        kind: 'memory',
        id: memory.id,
        verdict: input.feedback,
      });
    }
    if (caller.via !== 'script') {
      // Bookkeeping of ids, not an audit event.
      await recordUse(tx, caller, [{ kind: 'memory', id: memory.id, event: 'read' }], randomUUID());
    }
    const why = await memoryWhy(tx, caller, memory.id);
    const access = await shownAccess(tx, caller, memory.id);
    const read: Memory = {
      ...memory,
      evidence,
      ...(why ? { why, confidence: why.confidence } : {}), // one number, worked out once
      ...(access ? { access } : {}),
    };
    await recordAudit(tx, caller, {
      action: 'memory.read',
      resourceKind: 'memory',
      resourceId: memory.id,
    });
    return read;
  });
}
