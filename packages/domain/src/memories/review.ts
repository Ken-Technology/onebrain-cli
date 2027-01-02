import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { liftTier } from '../loop/save.ts';
import { tierFor } from '../salience/tier.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { Ctx, Memory } from '../types.ts';
import { forget } from './forget.ts';
import { isUuid, loadMemory, visibleTo } from './shape.ts';

// The same hint for a hidden memory, a missing one and an id that is not one (access/hints.ts).
const notFound = () => idNotFound('No such memory');

/** The reason stored with a rejected memory when the person gave none. */
export const REJECT_REASON = 'Rejected in review';

/**
 * Nothing waits for this: a memory is live in search from the moment it is saved, accepted or not.
 * Only a person may accept or reject one, in the app or the CLI: never an agent, and never
 * anything through MCP, whoever signed in. The rule improvements/policy.ts holds for improvements,
 * written here so this file does not depend on that one. Decided before any lookup, so it says
 * nothing about the id.
 */
function requirePersonDecides(caller: Caller): void {
  if (caller.kind === 'agent' || caller.via === 'mcp') {
    throw new DomainError(
      'forbidden',
      'Only a person can accept or reject a memory, in the app or the CLI, not an AI client',
    );
  }
}

/**
 * POST memories/{id}/accept: an unreviewed memory becomes accepted, with who decided and when, and
 * takes the person's own tier for this channel when that is stronger (liftTier, as their save of
 * the same words would). Search reads the status live, so no chunk job. One lock, the memory row,
 * as forget takes it.
 */
export async function acceptMemory(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<Memory> {
  requireScope(caller, 'remember');
  requirePersonDecides(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing memory decrypts nothing
    if (!isUuid(input.id)) {
      throw notFound();
    }
    const [row] = await tx.execute<{
      folder_node_id: string | null;
      status: Memory['status'];
      text_enc: Buffer;
    }>(sql`
      select m.folder_node_id, m.status, m.text_enc
      from memories m left join nodes n on n.id = m.folder_node_id
      where m.id = ${input.id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}
      for update of m`);
    if (!row) {
      throw notFound();
    }
    if (row.folder_node_id) {
      await assertCanWrite(tx, caller, row.folder_node_id);
    }
    if (row.status !== 'unreviewed') {
      throw new DomainError('invalid_request', `The memory is already ${row.status}`);
    }
    await tx.execute(sql`
      update memories
         set status = 'accepted', decided_by = ${caller.principalId}, decided_at = now()
       where id = ${input.id} and workspace_id = ${caller.workspaceId}`);
    // The person vouches for these words: the memory takes the tier their own save of them would
    // get on this channel (D6: 1 in the web app), when that is stronger.
    const text = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'memories.text_enc',
      input.id,
      row.text_enc,
    );
    const tier = tierFor({
      sourceKind: 'agent_save',
      callerKind: caller.kind,
      via: caller.via,
      untrusted: detectInstructions(text),
    });
    await liftTier(tx, caller.workspaceId, input.id, tier, text);
    const memory = await loadMemory(tx, ctx, caller, input.id);
    if (!memory) {
      throw notFound();
    }
    await recordAudit(tx, caller, {
      action: 'memory.accept',
      resourceKind: 'memory',
      resourceId: input.id,
    });
    return memory;
  });
}

/**
 * POST memories/{id}/reject: the person's forget, unchanged (retired, the vector kept so the loop
 * does not learn it again, the reason stored, memory.forget recorded, the chunk job queued), then
 * rejected with who decided and when. Two transactions: forget is called, not copied. A failure
 * between them leaves the memory retired, which is the safe half; a retry then answers 400.
 */
export async function rejectMemory(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; reason?: string },
): Promise<Memory> {
  requireScope(caller, 'remember');
  requirePersonDecides(caller);
  const reason = input.reason?.trim() || REJECT_REASON;
  // Refuses what reject refuses: hidden or missing (404), read-only (403), already retired or
  // rejected (400), a revoked key (423). Only unreviewed and accepted memories get past it.
  await forget(ctx, caller, { id: input.id, reason });
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // the key may have been revoked since forget
    // The update takes the row lock. Only the memory forget just retired matches.
    const [row] = await tx.execute<{ id: string }>(sql`
      update memories
         set status = 'rejected', decided_by = ${caller.principalId}, decided_at = now()
       where id = ${input.id} and workspace_id = ${caller.workspaceId} and status = 'retired'
      returning id`);
    if (!row) {
      throw notFound();
    }
    const memory = await loadMemory(tx, ctx, caller, input.id);
    if (!memory) {
      throw notFound();
    }
    await recordAudit(tx, caller, {
      action: 'memory.reject',
      resourceKind: 'memory',
      resourceId: input.id,
    });
    return memory;
  });
}
