import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { isUuid } from '../../improvements/shape.ts';
import type { LoopDeps } from '../../types.ts';
import type { ApplyHook } from '../propose/direct.ts';

/**
 * Whether an open private proposal targets a file in its owner's private space (S-tier D4): a
 * node under that person's me/ (visibility private, owned by private_to). Not once its owner
 * shared it for review (shared_by set: a person's ask). Reads by the id; writes nothing.
 */
export async function inOwnersSpace(tx: Tx, improvementId: string): Promise<boolean> {
  if (!isUuid(improvementId)) return false;
  const [row] = await tx.execute<{ ok: boolean | null }>(sql`
    select i.private_to is not null and i.shared_by is null
           and i.status in ('pending', 'deferred')
           and n.visibility = 'private' and n.owner_principal_id = i.private_to as ok
    from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
    where i.id = ${improvementId}`);
  return row?.ok === true;
}

/**
 * Whether applyGated may apply a private proposal of the loop (otherwise refused as private): only
 * to a file in its owner's private space. The writers rule is then skipped: the owner is the one
 * writer of their private file. Every other content check still runs.
 */
export const mayApplyPrivate: ApplyHook = async (tx: Tx, _deps: LoopDeps, improvementId: string) =>
  inOwnersSpace(tx, improvementId);
