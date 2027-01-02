import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.ts';
import { fieldDecrypter } from '../../crypto/index.ts';
import { effectiveWritePolicy } from '../../improvements/policy.ts';
import { isUuid } from '../../improvements/shape.ts';
import type { Citation, LoopDeps } from '../../types.ts';
import { redactForReader } from '../extract.ts';
import { loopCaller } from '../guard.ts';
import { Edit } from '../prompts/draft.ts';
import { createLoopImprovement } from '../propose/create.ts';
import { applyEdits } from '../propose/edits.ts';
import { feedAllowed } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';

const StoredEdits = z.array(Edit).min(1);

/**
 * Rebuilds a stale loop proposal against its file's current version from the edits it stored
 * (improvements.edits_enc), with no model call. True when a new pending proposal with the same
 * title, reason, edits and citations now stands on the current version and the old one is
 * superseded. False, with nothing written, when the proposal must go the old way (superseded and
 * drafted again): an admin locked the file for the loop since the settle step read it (the old
 * way supersedes it, and nothing is drafted there until unlock), it is no longer pending or no
 * longer stale, it has no stored edits, its owner shared it, the folder would apply the change
 * with no person looking, the file is too long to draft, an edit no longer fits or would be
 * redacted today, or a cited memory may no longer feed the file. The gates are a draft's
 * (propose/draft.ts): every edit must apply.
 *
 * Call it in a transaction of its own: createLoopImprovement records its audit events inside, and
 * an audit event is the last thing a transaction does before it ends. Lock order as core's accept:
 * the file, then the proposal. The one write after the audit events is on the row this
 * transaction inserted, which nobody else can hold.
 */
export async function rebaseProposal(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  proposal: { id: string; node_id: string },
): Promise<boolean> {
  // Row-level security shows the loop role this workspace only, so both rows are this workspace's.
  const [file] = await tx.execute<{
    workspace_id: string;
    name: string;
    version: number;
    version_id: string;
    body_enc: Buffer;
    in_skill: boolean;
  }>(sql`
    select n.workspace_id, n.name, n.current_version as version, v.id as version_id, v.body_enc,
           exists (select 1 from nodes s where s.workspace_id = n.workspace_id and s.id = any (n.ancestors)
                   and s.kind = 'skill' and s.deleted_at is null) as in_skill
    from nodes n
    join file_versions v on v.workspace_id = n.workspace_id and v.node_id = n.id and v.version = n.current_version
    where n.id = ${proposal.node_id} and n.kind = 'file' and n.deleted_at is null
      and not loop_locked(n.id)
    for update of n`);
  if (!file) return false;
  const [old] = await tx.execute<{
    base_version: number;
    title_enc: Buffer;
    why_enc: Buffer;
    edits_enc: Buffer;
    citations: Citation[] | null;
    private_to: string | null;
  }>(sql`
    select base_version, title_enc, why_enc, edits_enc, citations, private_to
    from improvements
    where id = ${proposal.id} and node_id = ${proposal.node_id} and status = 'pending'
      and proposed_by = ${agentId} and shared_by is null and edits_enc is not null
    for update`);
  const version = Number(file.version);
  if (!old || Number(old.base_version) === version) return false;

  // A rebase never publishes. Where createLoopImprovement would hand the change to applyDirect
  // (a shared proposal on an ordinary file in a direct folder), the proposal is drafted again and
  // the draft path applies it and queues its chunks. A rebase could not give applyDirect the
  // memories the first draft read (`offered`, never stored), only the ones it cites. And should
  // the folder become direct after this read, createLoopImprovement never applies it (neverApply).
  const isSkill = file.name === 'SKILL.md';
  if (
    old.private_to === null &&
    !isSkill &&
    !file.in_skill &&
    (await effectiveWritePolicy(tx, proposal.node_id)) === 'direct'
  ) {
    return false;
  }

  const workspaceId = file.workspace_id;
  const open = await fieldDecrypter(tx, deps, workspaceId);
  const body = open('file_versions.body_enc', file.version_id, file.body_enc);
  if (body.length > thresholds(deps.env).windowTokens * 4) return false; // a draft is not sent for it either
  // As stored, unknown fields included: Zod's copy drops what the schema does not name, and task
  // 30 keeps the memories behind each edit there.
  const stored: unknown = JSON.parse(open('improvements.edits_enc', proposal.id, old.edits_enc));
  const edits = StoredEdits.safeParse(stored);
  if (!edits.success) return false;
  for (const edit of edits.data) {
    const text = edit.op === 'replace' ? edit.with : edit.text;
    if (redactForReader(text) !== text) return false; // the redactor knows more today
  }
  const result = applyEdits(body, edits.data, { isSkill });
  if (result.applied !== edits.data.length || result.body === body) return false;
  const memoryIds = (old.citations ?? [])
    .filter((citation) => citation.kind === 'memory' && isUuid(citation.ref))
    .map((citation) => citation.ref);
  // What createLoopImprovement would refuse with a throw is asked first, so nothing throws here.
  if (!(await feedAllowed(tx, old.private_to, proposal.node_id, memoryIds))) return false;

  // Supersedes the stale proposal (it is the loop's pending one on this node with this
  // private_to), writes the new one and points the memories' rows at it.
  const created = await createLoopImprovement(tx, deps, agentId, {
    nodeId: proposal.node_id,
    baseVersion: version,
    title: open('improvements.title_enc', proposal.id, old.title_enc),
    why: open('improvements.why_enc', proposal.id, old.why_enc),
    newBody: result.body,
    memoryIds,
    privateTo: old.private_to,
    edits: stored as Edit[],
    // The folder's policy was read above, and an admin may make it direct before
    // createLoopImprovement reads it again: the rebased proposal is created pending and never
    // applied here. It waits for no person: it keeps the old row's age (below), so settleDeferred,
    // the step after settleProposals in the same tick, gates it as it would have gated the old row.
    neverApply: true,
    detail: { kind: 'edit', editsApplied: result.applied, editsDropped: 0, editsDroppedForMark: 0 },
  });
  // The same proposal on a new version keeps its age: memories that started waiting before the
  // rebase still count toward "replaced" (verdict in lifecycle.ts). Copied in SQL, so no
  // microsecond is lost on the way through a Date.
  await tx.execute(sql`
    update improvements
       set created_at = (select created_at from improvements where id = ${proposal.id})
     where id = ${created.improvementId}`);
  await recordAudit(tx, loopCaller(workspaceId, agentId, old.private_to), {
    action: 'loop.rebase',
    resourceKind: 'improvement',
    resourceId: created.improvementId,
    detail: {
      nodeId: proposal.node_id,
      from: proposal.id,
      fromVersion: Number(old.base_version),
      toVersion: version,
      edits: result.applied,
      memories: memoryIds.length,
      private: old.private_to !== null,
    },
  });
  return true;
}
