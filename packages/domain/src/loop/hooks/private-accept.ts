import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { accessLevel } from '../../access/index.ts';
import { requirePath } from '../../agents/scopes.ts';
import { recordAudit } from '../../audit/record.ts';
import { DomainError } from '../../errors.ts';
import { effectiveWritePolicy } from '../../improvements/policy.ts';
import {
  type BareImprovement,
  isUuid,
  type Loaded,
  loadImprovements,
} from '../../improvements/shape.ts';
import type { Ctx } from '../../types.ts';
import { lockMemories } from '../propose/create.ts';
import { assertEvidenceAllowed } from './evidence-check.ts';

/**
 * Whether the proposal is still private to its owner. Row-level security shows such a row to that
 * person alone (packages/db/sql/78-private-improvements.sql), so a caller who has loaded it and
 * gets true here is its owner; core's requirePerson has already refused their agents.
 */
async function isPrivate(tx: Tx, id: string): Promise<boolean> {
  const [row] = await tx.execute<{ private_to: string | null }>(
    sql`select private_to from improvements where id = ${id}`,
  );
  return Boolean(row?.private_to);
}

/** The checks core makes after the hook, for the cases the hook decides itself. */
function requirePending(caller: Caller, found: Loaded): void {
  requirePath(caller, found.improvement.path);
  if (found.improvement.status !== 'pending') {
    throw new DomainError('invalid_request', `The improvement is ${found.improvement.status}`);
  }
}

/**
 * The proposal, locked, after its file: 409 when it was decided since it was loaded, as core's
 * accept and dismiss answer (the tick may have superseded it while this waited for the file). The
 * two definer functions below would refuse it as they refuse a caller who may not (OB403, 403).
 */
async function lockPending(tx: Tx, id: string): Promise<void> {
  const [row] = await tx.execute<{ status: string }>(
    sql`select status from improvements where id = ${id} for update`,
  );
  if (row?.status !== 'pending') {
    throw new DomainError('conflict', 'The improvement was decided while this ran');
  }
}

const reload = async (tx: Tx, ctx: Ctx, caller: Caller, id: string): Promise<BareImprovement> => {
  const [after] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${id}`, 1);
  return (after as NonNullable<typeof after>).improvement;
};

const citedMemoryIds = (found: Loaded) =>
  found.improvement.citations
    .filter((citation) => citation.kind === 'memory')
    .map((citation) => citation.ref);

/**
 * Called by acceptImprovement right after it loaded the improvement. For a proposal private to its
 * owner, accepting is their consent to share the change: one statement clears private_to and names
 * them in shared_by. Then, when the folder is direct and they may write the file, this returns null
 * and core's accept goes on in the same transaction, as that person. In every other case the
 * proposal stays pending, now an ordinary one for the file's reviewers, and is returned as it is.
 * The memories it cites stay private either way. Null at once for a proposal that is not private.
 * Locks the file first, then the proposal, then (when core goes on) the cited memories in id order,
 * and only then the audit lock: the order of core's accept, of every file write and of the tick's
 * supersede (loop/tick/lifecycle.ts), and memories before the audit lock as merge, forget and a
 * source's delete take them. Before the
 * share it checks the evidence as core's accept does, so a proposal that rests on a memory its
 * owner forgot is never shown to the file's reviewers: 409 outdated, and nothing is shared.
 *
 * After S-tier task 08 the loop drafts a private proposal only for a file in its owner's private
 * space and creates it deferred, and the gate settles it; a pending private proposal on a shared
 * file is one from before, which the tick drops (loop/gates/private.ts). This share path stays for
 * the owner's explicit act on such a row until then.
 */
export async function acceptPrivate(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  found: Loaded,
): Promise<BareImprovement | null> {
  const id = found.improvement.id;
  if (!(await isPrivate(tx, id))) return null;
  requirePending(caller, found);
  // As core's accept locks it: a file deleted while this waited is gone, so 404.
  const [node] = await tx.execute(
    sql`select id from nodes where id = ${found.nodeId} and deleted_at is null for update`,
  );
  if (!node) throw new DomainError('not_found', 'No such file');
  await lockPending(tx, id);
  await assertEvidenceAllowed(tx, { id, nodeId: found.nodeId, proposedBy: found.proposedById });
  // Refuses with OB403 (403 forbidden) unless the caller is the owner, in person.
  await tx.execute(sql`select share_private_improvement(${id}::uuid)`);
  const level = await accessLevel(tx, found.nodeId);
  const applies =
    (level === 'edit' || level === 'manage') &&
    (await effectiveWritePolicy(tx, found.nodeId)) === 'direct';
  const shared = applies ? null : await reload(tx, ctx, caller, id);
  // Core's accept goes on to settle_improvement, which locks the cited memories. Merge, forget and
  // a source's delete take memories first and the audit lock last, so they are taken here, in id
  // order, before this hook's audit event.
  if (applies) {
    await lockMemories(tx, caller.workspaceId, citedMemoryIds(found).filter(isUuid));
  }
  // Last statement of this hook. When core goes on, its improvement.accept follows.
  await recordAudit(tx, caller, {
    action: 'improvement.share',
    resourceKind: 'improvement',
    resourceId: id,
    detail: { nodeId: found.nodeId, memories: citedMemoryIds(found).length },
  });
  return shared;
}

/**
 * Called by dismissImprovement right after it loaded the improvement, before its write check: the
 * owner of a private proposal may only read the file. Dismisses it for that person, keeps it
 * private, and sets its cited memories' rows on the file to considered. Null for any other
 * proposal, and core's dismiss goes on. The file first, then the proposal, as core's dismiss.
 */
export async function dismissPrivate(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  found: Loaded,
): Promise<BareImprovement | null> {
  const id = found.improvement.id;
  if (!(await isPrivate(tx, id))) return null;
  requirePending(caller, found);
  await tx.execute(sql`select id from nodes where id = ${found.nodeId} for update`);
  await lockPending(tx, id);
  const [row] = await tx.execute<{ n: number }>(
    sql`select dismiss_private_improvement(${id}::uuid) as n`,
  );
  const dismissed = await reload(tx, ctx, caller, id);
  await recordAudit(tx, caller, {
    action: 'improvement.dismiss',
    resourceKind: 'improvement',
    resourceId: id,
    detail: { nodeId: found.nodeId, private: true, memories: Number(row?.n ?? 0) },
  });
  return dismissed;
}
