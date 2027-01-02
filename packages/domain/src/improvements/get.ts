import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { editEvidence } from '../loop/hooks/edit-evidence.ts';
import { drawnOutsidePrefix } from '../loop/hooks/key-prefix.ts';
import type { Ctx, ImprovementDetail } from '../types.ts';
import { reviewersOf } from './policy.ts';
import { isUuid, loadImprovements } from './shape.ts';

/** GET improvements/{id}, with the proposed and the current body, and who may accept it. */
export async function getImprovement(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<ImprovementDetail> {
  requireScope(caller, 'read');
  const missing = () => idNotFound('No such improvement');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing improvement decrypts nothing
    if (!isUuid(input.id)) throw missing();
    const [found] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${input.id}`, 1);
    if (!found) throw missing();
    try {
      requirePath(caller, found.improvement.path);
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing improvement, not a sign that
      // one exists.
      if (error instanceof DomainError && error.code === 'insufficient_scope') throw missing();
      throw error;
    }
    // The same answer for a loop proposal drawn from memories outside the key's prefix: its text
    // says what they say (loop/hooks/key-prefix.ts).
    if (await drawnOutsidePrefix(tx, caller, input.id)) throw missing();
    const newBody = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'improvements.new_body_enc',
      found.improvement.id,
      found.newBodyEnc,
    );
    const [row] = await tx.execute<{ id: string; body_enc: Uint8Array }>(sql`
      select v.id, v.body_enc from file_versions v
      join nodes n on n.id = v.node_id and n.current_version = v.version
      where n.id = ${found.nodeId}`);
    const currentBody = row
      ? await decryptField(
          tx,
          ctx,
          caller.workspaceId,
          'file_versions.body_enc',
          row.id,
          row.body_enc,
        )
      : '';
    // A loop proposal's applied edits, each with the quotes the caller may read (loop task 30).
    const edits = await editEvidence(tx, ctx, caller, input.id);
    // Who may accept it, as GET improvements says (list.ts): the change may not be on its page.
    const reviewers = (await reviewersOf(tx, [found.nodeId])).get(found.nodeId);
    await recordAudit(tx, caller, {
      action: 'improvement.read',
      resourceKind: 'improvement',
      resourceId: input.id,
      detail: { nodeId: found.nodeId },
    });
    return {
      ...found.improvement,
      reviewers: reviewers?.people ?? [],
      reviewersFrom: reviewers?.folderPath ?? null,
      newBody,
      currentBody,
      ...(edits ? { edits } : {}),
    };
  });
}
