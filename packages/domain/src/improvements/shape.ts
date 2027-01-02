import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { withFieldDecrypter } from '../crypto/fields.ts';
import type {
  Citation,
  Ctx,
  DeferredReason,
  GateDropReason,
  Improvement,
  ImprovementOrigin,
  RevertReason,
} from '../types.ts';

export { isUuid } from '../ids.ts';

/** An improvement as the table holds it: who decides (reviewers, reviewersFrom) is added by the caller. */
export type BareImprovement = Omit<Improvement, 'reviewers' | 'reviewersFrom'>;

export type Loaded = {
  improvement: BareImprovement;
  nodeId: string;
  newBodyEnc: Uint8Array;
  proposedById: string;
  proposerOwnerId: string | null;
  createdUs: string; // created_at in microseconds since 1970: the key of GET improvements' cursor
};

const iso = (value: string | Date) => new Date(value).toISOString();

/**
 * Improvements matching `where` (it may use the aliases i, n), newest first, with names and
 * decrypted title and reason. proposedByKind: loop for the workspace's one-brain agent, agent for
 * any other agent, user otherwise (a proposer the caller cannot read included). private: still
 * private to its owner, the one person row-level security shows it to (packages/db/sql/
 * 78-private-improvements.sql), so to an API caller it is theirs. The page is decrypted as one
 * batch: the workspace key is read once, not once for each title and reason.
 */
export async function loadImprovements(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  where: SQL,
  limit: number,
): Promise<Loaded[]> {
  const rows = await tx.execute<{
    id: string;
    node_id: string;
    base_version: number;
    title_enc: Uint8Array;
    why_enc: Uint8Array;
    new_body_enc: Uint8Array;
    citations: Citation[] | null;
    status: Improvement['status'];
    created_at: string;
    decided_at: string | null;
    path: string;
    proposed_by: string;
    proposed_by_name: string | null;
    proposer_owner: string | null;
    decided_by: string | null;
    decided_by_name: string | null;
    decided_by_email: string | null;
    asked_by: string | null;
    asked_by_name: string | null;
    created_us: string;
    proposed_by_kind: NonNullable<Improvement['proposedByKind']>;
    private: boolean;
    origin: ImprovementOrigin | null;
    drop_reason: GateDropReason | null;
    deferred_reason: DeferredReason | null;
    applied_version: number | null;
    reverted_at: string | null;
    revert_reason: RevertReason | null;
  }>(sql`
    select i.id, i.node_id, i.base_version, i.title_enc, i.why_enc, i.new_body_enc, i.citations,
           i.status, i.created_at, i.decided_at, n.path,
           i.origin, i.drop_reason, i.deferred_reason, i.applied_version, i.reverted_at,
           i.revert_reason,
           i.proposed_by, pb.display_name as proposed_by_name, pb.owner_principal_id as proposer_owner,
           i.decided_by, db.display_name as decided_by_name, db.email as decided_by_email,
           i.asked_by, ab.display_name as asked_by_name,
           (extract(epoch from i.created_at) * 1000000)::bigint::text as created_us,
           case when i.proposed_by = (select loop_agent_id()) then 'loop'
                when pb.kind = 'agent' then 'agent'
                else 'user' end as proposed_by_kind,
           i.private_to is not null as private
    from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
    left join principals pb on pb.id = i.proposed_by
    left join principals db on db.id = i.decided_by
    left join principals ab on ab.id = i.asked_by
    where ${where}
    order by i.created_at desc, i.id
    limit ${limit}`);
  if (rows.length === 0) {
    return []; // nothing to decrypt: the key is not read, as before
  }
  return withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
    rows.map((row) => ({
      nodeId: row.node_id,
      newBodyEnc: row.new_body_enc,
      proposedById: row.proposed_by,
      proposerOwnerId: row.proposer_owner,
      createdUs: row.created_us,
      improvement: {
        id: row.id,
        path: row.path,
        baseVersion: row.base_version,
        status: row.status,
        citations: row.citations ?? [],
        title: decrypt('improvements.title_enc', row.id, row.title_enc),
        why: decrypt('improvements.why_enc', row.id, row.why_enc),
        proposedBy: { id: row.proposed_by, displayName: row.proposed_by_name ?? 'unknown' },
        proposedByKind: row.proposed_by_kind,
        askedBy: row.asked_by
          ? { id: row.asked_by, displayName: row.asked_by_name ?? 'unknown' }
          : null,
        decidedBy: row.decided_by
          ? {
              id: row.decided_by,
              displayName: row.decided_by_name ?? 'unknown',
              email: row.decided_by_email,
            }
          : null,
        decidedAt: row.decided_at ? iso(row.decided_at) : null,
        createdAt: iso(row.created_at),
        private: row.private,
        // Set by the loop's gate (loop/gate-write.ts): absent on a proposal it never handled.
        ...(row.origin ? { origin: row.origin } : {}),
        ...(row.drop_reason ? { dropReason: row.drop_reason } : {}),
        ...(row.deferred_reason ? { deferredReason: row.deferred_reason } : {}),
        ...(row.applied_version !== null ? { appliedVersion: row.applied_version } : {}),
        ...(row.reverted_at ? { revertedAt: iso(row.reverted_at) } : {}),
        ...(row.revert_reason ? { revertReason: row.revert_reason } : {}),
      },
    })),
  );
}
