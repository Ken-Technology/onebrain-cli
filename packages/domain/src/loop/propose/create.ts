import { randomUUID } from 'node:crypto';
import { type IMPROVEMENT_ORIGINS, improvements, type Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { encryptField } from '../../crypto/index.ts';
import { DomainError } from '../../errors.ts';
import { effectiveWritePolicy } from '../../improvements/policy.ts';
import { type RedactionKind, redact } from '../../redaction/index.ts';
import type { CallMeta, Citation, DraftJob, LoopDeps } from '../../types.ts';
import { erasureEndedSince, holdsErasedTerm } from '../erasure-terms.ts';
import { privateStatus } from '../gates/private.ts';
import { reviewFolderStatus } from '../gates/review.ts';
import { loopCaller } from '../guard.ts';
import type { Edit } from '../prompts/draft.ts';
import { feedAllowed, uuids } from './select.ts';

/**
 * What a draft's apply takes: where its answer came from (CallMeta), and `readAt`, the database's
 * time before the model's input was read (databaseNow, taken by runDraft and by the batch job's
 * submit), which createLoopImprovement checks (task 204). None from a caller that does not know it.
 */
export type DraftMeta = CallMeta & { readAt?: string };

/** improvements.origin for each kind of job (the job kinds use hyphens, the column underscores). */
const ORIGIN: Record<DraftJob['kind'], (typeof IMPROVEMENT_ORIGINS)[number]> = {
  edit: 'draft',
  'new-file': 'new_file',
  'new-skill': 'new_skill',
  fix: 'fix',
  reverify: 'reverify',
};

/**
 * Memories the loop looked at for a node without citing them rest at this version of the file:
 * dueTargets holds them back until waiting rows make the node due again (a new file version
 * alone drafts nothing). Rows a proposal cites are left alone.
 */
export async function markConsidered(
  tx: Tx,
  job: Pick<DraftJob, 'workspaceId' | 'nodeId'>,
  memoryIds: string[],
  version: number,
): Promise<void> {
  if (memoryIds.length === 0) return;
  await tx.execute(sql`
    update memory_targets set state = 'considered', considered_version = ${version}, improvement_id = null, updated_at = now()
    where workspace_id = ${job.workspaceId} and node_id = ${job.nodeId}
      and memory_id = any (${uuids(memoryIds)}) and state in ('waiting', 'considered')`);
}

/**
 * Locks these memories in id order. Merge, forget and a source's delete (delete_source,
 * 83-loop-orphans.sql) take memories first, the rows that hang off them (memory_targets) after,
 * and the audit lock last; settle_improvement takes them in id order too. A transaction that
 * touches a memory's rows or records an audit event before it reaches these memories takes them
 * here first. A memory the caller may not see is not locked.
 */
export async function lockMemories(
  tx: Tx,
  workspaceId: string,
  memoryIds: readonly string[],
): Promise<void> {
  await tx.execute(sql`
    select id from memories
    where workspace_id = ${workspaceId} and id = any (${uuids([...memoryIds])})
    order by id for update`);
}

/**
 * The one place a loop improvement is written: core's proposeImprovement without its caller, for
 * the one-brain agent inside withLoop. It holds the node's lock, refuses a base version the file
 * has left and any memory that may not feed the file, replaces the loop's own pending proposal on
 * the node (same private_to; a shared one never touches a proposal with shared_by set), stores
 * title, reason and body redacted and encrypted with one citation per memory, and sets those
 * memories' rows on the node to cited. It applies nothing: a proposal created `deferred` is
 * applied or dropped by gateImprovement (loop/gate.ts), which the caller runs after this
 * transaction commits. `offered` is no longer read here; the caller hands it to the gate. One made
 * with `neverApply` (a rebase) is created pending. With `edits` it also stores them
 * (improvements.edits_enc). With `readAt` it refuses the proposal when an erasure ended after the
 * model read (task 204). loop.propose is the last statement.
 */
export async function createLoopImprovement(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  input: {
    nodeId: string;
    baseVersion: number;
    title: string;
    why: string;
    newBody: string;
    memoryIds: string[];
    // Every memory the draft was shown, cited or not (an edit draft's job.memoryIds). Not read
    // here: the caller hands it to gateImprovement after the commit.
    offered?: string[];
    privateTo: string | null;
    // The edits applied to the file, for a later rebase and the gate's verifier. A new file passes
    // one insert of its whole text; a new skill passes none.
    edits?: Edit[];
    // Created pending, whatever the folder's policy when this runs: the rebase sets it (tick/rebase.ts).
    neverApply?: boolean;
    // The database's time before the model read the file and the memories (DraftMeta.readAt).
    readAt?: string;
    detail?: {
      kind?: DraftJob['kind'];
      editsApplied?: number;
      editsDropped?: number;
      editsDroppedForMark?: number;
      editsDroppedForEvidence?: number;
    };
  },
): Promise<{ improvementId: string; status: 'pending' | 'deferred' }> {
  // Row-level security shows the loop role this workspace only, so the node found is this workspace's.
  const [node] = await tx.execute<{
    workspace_id: string;
    kind: string;
    current_version: number | null;
  }>(sql`
    select n.workspace_id, n.kind, n.current_version
    from nodes n where n.id = ${input.nodeId} and n.deleted_at is null for update of n`);
  if (node?.kind !== 'file') throw new DomainError('not_found', 'No such file');
  const current = Number(node.current_version ?? 0);
  if (current !== input.baseVersion) {
    throw new DomainError('conflict', 'The file has changed since baseVersion', {
      currentVersion: current,
    });
  }
  const workspaceId = node.workspace_id;
  const memoryIds = [...new Set(input.memoryIds)];
  // The cited memories, in id order, before their memory_targets rows below: a source's delete
  // locks them and then removes those rows (delete_source, 83-loop-orphans.sql), and a direct
  // apply writes them after the rows (settle_improvement). Before feedAllowed, so it judges them
  // as locked: a memory deleted while this waited is gone.
  await lockMemories(tx, workspaceId, memoryIds);
  if (!(await feedAllowed(tx, input.privateTo, input.nodeId, memoryIds))) {
    throw new DomainError('forbidden', 'A memory of this proposal may not feed this file');
  }
  // The model read the file, and the memories, before an erasure's pass may have masked them: what
  // it wrote may hold the term (task 200). Nothing of it is kept, and the job is drafted again from
  // the masked text, as a base the file has left is. So too when an erasure ended after the model
  // read (task 204): its term is gone, and an erasure in place masks no new version, so the base
  // check above does not see it either.
  const edited = (input.edits ?? []).flatMap((edit) =>
    Object.values(edit).filter((value): value is string => typeof value === 'string'),
  );
  if (
    (await holdsErasedTerm(tx, deps, workspaceId, [
      input.title,
      input.why,
      input.newBody,
      ...edited,
    ])) ||
    (input.readAt !== undefined && (await erasureEndedSince(tx, input.readAt)))
  ) {
    throw new DomainError('conflict', 'A term of this change is being erased');
  }
  const caller = loopCaller(workspaceId, agentId, input.privateTo);

  const replaced = await tx.execute<{ id: string }>(sql`
    update improvements set status = 'superseded'
    where workspace_id = ${workspaceId} and node_id = ${input.nodeId} and proposed_by = ${agentId} and status in ('pending', 'deferred')
      and ${input.privateTo ? sql`private_to = ${input.privateTo}` : sql`private_to is null and shared_by is null`}
    returning id`);
  const citations: Citation[] = memoryIds.map((ref) => ({ kind: 'memory', ref }));
  // The status it is created with (S-tier D1): deferred, so the caller runs the gate after this
  // transaction commits, and nothing is applied here. privateStatus() and reviewFolderStatus()
  // answer deferred (tasks 08 and 71): a private proposal and one in a folder set to review wait
  // for no person either. A rebase (neverApply) replaces a pending proposal by a pending one, which
  // the settle step of the same tick gates (tick/rebase.ts).
  const status: 'pending' | 'deferred' = input.neverApply
    ? 'pending'
    : input.privateTo !== null
      ? privateStatus()
      : (await effectiveWritePolicy(tx, input.nodeId)) === 'review'
        ? reviewFolderStatus()
        : 'deferred';
  const newId = randomUUID();
  // What redaction masks in the title, the why and the body, counted for the audit event.
  const found: Partial<Record<RedactionKind, number>> = {};
  const encrypt = (column: string, text: string) => {
    const redacted = redact(text);
    for (const [kind, count] of Object.entries(redacted.found) as [RedactionKind, number][]) {
      found[kind] = (found[kind] ?? 0) + count;
    }
    return encryptField(tx, deps, workspaceId, column, newId, redacted.text);
  };
  const [row] = await tx
    .insert(improvements)
    .values({
      id: newId,
      workspaceId,
      nodeId: input.nodeId,
      baseVersion: input.baseVersion,
      titleEnc: await encrypt('improvements.title_enc', input.title),
      whyEnc: await encrypt('improvements.why_enc', input.why),
      newBodyEnc: await encrypt('improvements.new_body_enc', input.newBody),
      citations,
      status,
      origin: ORIGIN[input.detail?.kind ?? 'edit'],
      deferredReason: status === 'deferred' ? 'gate' : null,
      proposedBy: agentId,
      privateTo: input.privateTo,
    })
    .returning({ id: improvements.id });
  const improvementId = (row as { id: string }).id;
  // The edits as applyEdits applied them, so the tick can rebuild this proposal when the file
  // moves on (tick/rebase.ts). The column is not in schema.ts (sql/85-improvement-edits.sql adds
  // it), so it is written by name. Not passed through redact as a whole: the new text of each
  // edit went through redactForReader, `find` and `afterHeading` are passages of a stored file,
  // and a mask written into JSON could break it or a passage's match.
  if (input.edits && input.edits.length > 0) {
    const editsEnc = await encryptField(
      tx,
      deps,
      workspaceId,
      'improvements.edits_enc',
      improvementId,
      JSON.stringify(input.edits),
    );
    await tx.execute(sql`
      update improvements set edits_enc = ${Buffer.from(editsEnc)}
      where workspace_id = ${workspaceId} and id = ${improvementId}`);
  }

  // A row a fix handled (fixed_at) is cited afresh: the fix step handles it again if the memory
  // goes stale under this change.
  await tx.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
    select ${workspaceId}, id, ${input.nodeId}, 'cited', ${improvementId}, 1 from unnest(${uuids(memoryIds)}) as id
    on conflict (memory_id, node_id) do update
      set state = 'cited', improvement_id = excluded.improvement_id, considered_version = null,
          fixed_at = null, updated_at = now()`);
  for (const old of replaced) {
    // What the replaced proposal cited and the new one does not is no longer behind a live proposal.
    await tx.execute(sql`
      update memory_targets set state = 'considered', considered_version = ${input.baseVersion}, improvement_id = null, updated_at = now()
      where workspace_id = ${workspaceId} and node_id = ${input.nodeId} and state = 'cited' and improvement_id = ${old.id}`);
    await recordAudit(tx, caller, {
      action: 'loop.supersede',
      resourceKind: 'improvement',
      resourceId: old.id,
      detail: { reason: 'replaced' },
    });
  }

  await recordAudit(tx, caller, {
    action: 'loop.propose',
    resourceKind: 'improvement',
    resourceId: improvementId,
    detail: {
      nodeId: input.nodeId,
      kind: input.detail?.kind ?? 'edit',
      memories: memoryIds.length,
      editsApplied: input.detail?.editsApplied ?? 0,
      editsDropped: input.detail?.editsDropped ?? 0,
      editsDroppedForMark: input.detail?.editsDroppedForMark ?? 0,
      // Only an edit draft has this count: a new file, a new skill and a rebase keep their detail.
      ...(input.detail?.editsDroppedForEvidence === undefined
        ? {}
        : { editsDroppedForEvidence: input.detail.editsDroppedForEvidence }),
      private: input.privateTo !== null,
      ...(Object.keys(found).length > 0 ? { redacted: found } : {}),
    },
  });
  return { improvementId, status };
}
