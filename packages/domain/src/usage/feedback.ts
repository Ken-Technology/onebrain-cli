import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { keyPaused, requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { isUuid, visibleTo } from '../memories/shape.ts';
import { findNode } from '../tree/nodes.ts';
import type { Ctx, Feedback } from '../types.ts';
import { recordUse } from './record.ts';

/** The use event each verdict records (D21; not_relevant is the eighth event, planner-notes 4). */
const EVENT_OF = {
  useful: 'feedback_useful',
  wrong: 'feedback_wrong',
  not_relevant: 'feedback_not_relevant',
} as const;

/** True when the key's path prefix admits the path. Outside it, the item is hidden, not refused. */
function onPath(caller: Caller, path: string): boolean {
  try {
    requirePath(caller, path);
    return true;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'insufficient_scope') return false;
    throw error;
  }
}

/**
 * The kind to record the item under when the caller may read it, else null: a memory as getMemory sees it, a
 * file as getFile does (as `skill` inside a skill), and a skill folder.
 */
async function readableKind(
  tx: Tx,
  caller: Caller,
  feedback: Feedback,
): Promise<Feedback['kind'] | null> {
  if (!isUuid(feedback.id)) return null;
  if (feedback.kind === 'memory') {
    const [row] = await tx.execute<{ folder: string | null }>(sql`
      select n.path as folder
        from memories m left join nodes n on n.id = m.folder_node_id
       where m.id = ${feedback.id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}`);
    return row && onPath(caller, row.folder ?? '') ? 'memory' : null;
  }
  const [row] = await tx.execute<{ path: string; in_skill: boolean }>(sql`
    select n.path,
           n.kind = 'skill' or exists (select 1 from nodes s
                    where s.workspace_id = n.workspace_id and s.id = any(n.ancestors)
                      and s.kind = 'skill') as in_skill
      from nodes n
     where n.id = ${feedback.id} and n.workspace_id = ${caller.workspaceId}
       and n.kind in ('file', 'skill') and n.deleted_at is null`);
  if (!row || !onPath(caller, row.path)) return null;
  const node = await findNode(tx, caller, row.path);
  if (node?.id !== feedback.id) return null;
  return row.in_skill ? 'skill' : 'file';
}

/**
 * An agent's verdict on an item it was shown (D21), inside the caller's transaction. An unreadable item is
 * not_found. A paused key is refused, so it moves no confidence. No audit event: the calling function's stays
 * last.
 */
export async function applyFeedback(tx: Tx, caller: Caller, feedback: Feedback): Promise<void> {
  if (caller.keyPausedAt !== undefined) throw keyPaused(caller.keyPausedAt);
  const known = ['memory', 'file', 'skill'].includes(feedback.kind);
  if (!known || !Object.hasOwn(EVENT_OF, feedback.verdict)) {
    throw new DomainError(
      'invalid_request',
      'feedback is a kind (memory, file or skill), an id and a verdict (useful, wrong or not_relevant)',
    );
  }
  const kind = await readableKind(tx, caller, feedback);
  if (!kind) throw idNotFound('No such item');
  if (caller.via === 'script') return; // an operator's comparison or eval run records no use (M14)
  await recordUse(tx, { workspaceId: caller.workspaceId, principalId: caller.principalId }, [
    { kind, id: feedback.id, event: EVENT_OF[feedback.verdict] },
  ]);
}

/**
 * A verdict carried on a read or a search. A paused key keeps the read scope, so it gets its answer and the
 * verdict is dropped without a trace.
 */
export async function applyReadFeedback(tx: Tx, caller: Caller, feedback: Feedback): Promise<void> {
  if (caller.keyPausedAt !== undefined) return;
  await applyFeedback(tx, caller, feedback);
}

/**
 * POST feedback: the same verdict as its own request. Task 26. A revoked key answers 423, a paused
 * key 403 key_paused.
 */
export async function giveFeedback(ctx: Ctx, caller: Caller, feedback: Feedback): Promise<void> {
  requireScope(caller, 'read');
  await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a verdict decrypts nothing
    await applyFeedback(tx, caller, feedback);
    await recordAudit(tx, caller, {
      action: 'feedback.give',
      resourceKind: feedback.kind,
      resourceId: feedback.id,
      detail: { kind: feedback.kind, verdict: feedback.verdict },
    });
  });
}
