import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../audit/record.ts';
import { fieldDecrypter } from '../crypto/index.ts';
import { isUuid } from '../improvements/shape.ts';
import type {
  Citation,
  DeferredReason,
  GateDropReason,
  ImprovementOrigin,
  LoopDeps,
  SourceTier,
  VerifyState,
} from '../types.ts';
import type { GateResult } from './gate.ts';
import { loopCaller } from './guard.ts';
import { Edit } from './prompts/draft.ts';
import { lockMemories } from './propose/create.ts';
import { uuids } from './propose/select.ts';

/** One memory a gated change cites, with the quotes that support it and its memory check. */
export type GatedMemory = {
  id: string;
  text: string;
  tier: SourceTier;
  verifyState: VerifyState | null;
  quotes: string[];
};

/** One improvement as the gate reads it. */
export type Gated = {
  improvementId: string;
  status: 'deferred' | 'pending';
  origin: ImprovementOrigin | null;
  nodeId: string;
  /** nodes.kind of the target: 'file', 'skill', ... */
  nodeKind: string;
  path: string;
  privateTo: string | null;
  /** Its owner shared a private proposal for review: a person's ask. */
  sharedBy: string | null;
  /** A person asked for review (putFile with propose, publishSkill with ask). */
  askedBy: string | null;
  /** Proposed by the workspace's one-brain agent. */
  byLoop: boolean;
  /** A SKILL.md, or a file under a skill. */
  inSkill: boolean;
  baseVersion: number;
  gateAttempts: number;
  deferredReason: DeferredReason | null;
  /** improvements.title_enc, decrypted. */
  title: string;
  /** improvements.why_enc, decrypted. */
  why: string;
  /** improvements.new_body_enc, decrypted. */
  newBody: string;
  /** improvements.edits_enc, decrypted; [] when none was stored. */
  edits: Edit[];
  /** The memories it cites (its citations), with their evidence quotes. */
  memories: GatedMemory[];
};

/** One gate for one kind of change. 'continue' hands the change to the next gate. */
export type GateStep = (
  deps: LoopDeps,
  workspaceId: string,
  loaded: Gated,
) => Promise<GateResult | 'continue'>;

const MAX_QUOTES = 2; // per memory, as the draft prompt takes
const StoredEdits = z.array(Edit);

const citedIds = (citations: Citation[] | null) =>
  (citations ?? [])
    .filter((citation) => citation.kind === 'memory' && isUuid(citation.ref))
    .map((citation) => citation.ref);

/**
 * One improvement as a gate reads it, decrypted, or null when there is none or it is neither
 * deferred nor pending. Read as the loop: row-level security shows this workspace only.
 */
export async function loadGated(
  tx: Tx,
  deps: LoopDeps,
  improvementId: string,
): Promise<Gated | null> {
  if (!isUuid(improvementId)) return null;
  const [row] = await tx.execute<{
    workspace_id: string;
    node_id: string;
    status: string;
    origin: ImprovementOrigin | null;
    private_to: string | null;
    shared_by: string | null;
    asked_by: string | null;
    by_loop: boolean;
    base_version: number;
    gate_attempts: number;
    deferred_reason: DeferredReason | null;
    title_enc: Buffer;
    why_enc: Buffer;
    new_body_enc: Buffer;
    edits_enc: Buffer | null;
    citations: Citation[] | null;
    kind: string;
    path: string;
    in_skill: boolean;
  }>(sql`
    select i.workspace_id, i.node_id, i.status, i.origin, i.private_to, i.shared_by, i.asked_by,
           i.proposed_by = app_principal_id() as by_loop, i.base_version, i.gate_attempts,
           i.deferred_reason, i.title_enc, i.why_enc, i.new_body_enc, i.edits_enc, i.citations,
           n.kind::text as kind, n.path,
           n.name = 'SKILL.md' or exists (
             select 1 from nodes s
             where s.workspace_id = n.workspace_id and s.id = any (n.ancestors) and s.kind = 'skill'
           ) as in_skill
    from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
    where i.id = ${improvementId}`);
  if (!row || (row.status !== 'deferred' && row.status !== 'pending')) return null;
  const ws = row.workspace_id;
  const ids = citedIds(row.citations);
  const memories = await tx.execute<{
    id: string;
    text_enc: Buffer;
    tier: number;
    verify_state: VerifyState | null;
  }>(sql`
    select id, text_enc, coalesce(source_tier, 4)::int as tier, verify_state from memories
    where workspace_id = ${ws} and id = any (${uuids(ids)}) order by id`);
  const quotes = await tx.execute<{ id: string; memory_id: string; quote_enc: Buffer }>(sql`
    select id, memory_id, quote_enc from memory_evidence
    where workspace_id = ${ws} and memory_id = any (${uuids(ids)}) order by created_at, id`);
  const open = await fieldDecrypter(tx, deps, ws);
  let edits: Edit[] = [];
  if (row.edits_enc) {
    try {
      const stored = StoredEdits.safeParse(
        JSON.parse(open('improvements.edits_enc', improvementId, row.edits_enc)),
      );
      if (stored.success) edits = stored.data;
    } catch {
      // Not JSON: the claims fall back to the title and the reason.
    }
  }
  return {
    improvementId,
    status: row.status,
    origin: row.origin,
    nodeId: row.node_id,
    nodeKind: row.kind,
    path: row.path,
    privateTo: row.private_to,
    sharedBy: row.shared_by,
    askedBy: row.asked_by,
    byLoop: row.by_loop,
    inSkill: row.in_skill,
    baseVersion: Number(row.base_version),
    gateAttempts: Number(row.gate_attempts),
    deferredReason: row.deferred_reason,
    title: open('improvements.title_enc', improvementId, row.title_enc),
    why: open('improvements.why_enc', improvementId, row.why_enc),
    newBody: open('improvements.new_body_enc', improvementId, row.new_body_enc),
    edits,
    memories: memories.map((memory) => ({
      id: memory.id,
      text: open('memories.text_enc', memory.id, memory.text_enc),
      tier: memory.tier as SourceTier,
      verifyState: memory.verify_state,
      quotes: quotes
        .filter((quote) => quote.memory_id === memory.id)
        .slice(0, MAX_QUOTES)
        .map((quote) => open('memory_evidence.quote_enc', quote.id, quote.quote_enc)),
    })),
  };
}

/**
 * Drops an open improvement with a reason code: nothing is applied and nothing waits for a
 * person. Locks the file's node, then the cited memories, as every loop write does. The
 * proposal's cited rows rest at its base version (the file is drafted again only when new
 * memories wait on it); for `moved` they wait again, so the file is drafted from its new version
 * at the next tick. settle_improvement is not used: it knows accepted and dismissed only.
 * A revert (origin revert, tick/revert.ts) dropped for any reason hands the change it was to undo
 * to the derived fix, as the revert step's handToFix does (task 191): reverted_by names the change
 * itself, its revert_reason stays, so the fix takes its claims out of the file as it is now
 * instead of the change staying for good. Records loop.drop last. Does nothing when the
 * improvement was decided meanwhile.
 */
export async function dropImprovement(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
  reason: GateDropReason,
): Promise<void> {
  if (!isUuid(improvementId)) return;
  const [found] = await tx.execute<{
    workspace_id: string;
    node_id: string;
    base_version: number;
    citations: Citation[] | null;
    origin: ImprovementOrigin | null;
  }>(
    sql`select workspace_id, node_id, base_version, citations, origin from improvements where id = ${improvementId}`,
  );
  if (!found) return;
  const ws = found.workspace_id;
  await tx.execute(
    sql`select id from nodes where workspace_id = ${ws} and id = ${found.node_id} for update`,
  );
  await lockMemories(tx, ws, citedIds(found.citations));
  const changed = await tx.execute(sql`
    update improvements
       set status = 'dropped', drop_reason = ${reason}, deferred_reason = null,
           decided_at = ${deps.now().toISOString()}::timestamptz
     where workspace_id = ${ws} and id = ${improvementId} and status in ('pending', 'deferred')
    returning id`);
  if (changed.length === 0) return;
  if (reason === 'moved') {
    await tx.execute(sql`
      update memory_targets
         set state = 'waiting', improvement_id = null, considered_version = null, updated_at = now()
       where workspace_id = ${ws} and node_id = ${found.node_id}
         and state = 'cited' and improvement_id = ${improvementId}`);
  } else {
    await tx.execute(sql`
      update memory_targets
         set state = 'considered', considered_version = ${found.base_version},
             improvement_id = null, updated_at = now()
       where workspace_id = ${ws} and node_id = ${found.node_id}
         and state = 'cited' and improvement_id = ${improvementId}`);
  }
  if (found.origin === 'revert') {
    await tx.execute(sql`
      update improvements set reverted_by = id, reverted_at = null
       where workspace_id = ${ws} and reverted_by = ${improvementId} and id <> ${improvementId}`);
  }
  await recordAudit(tx, loopCaller(ws, agentId), {
    action: 'loop.drop',
    resourceKind: 'improvement',
    resourceId: improvementId,
    detail: { improvementId, nodeId: found.node_id, reason },
  });
}

/**
 * Keeps an open improvement as deferred with the reason it waits. No person sees it as a queue.
 * A pending row (one from before the gate) becomes deferred here too. The caller records
 * loop.defer when the reason changed.
 */
export async function deferImprovement(
  tx: Tx,
  improvementId: string,
  reason: DeferredReason,
): Promise<void> {
  await tx.execute(sql`
    update improvements set status = 'deferred', deferred_reason = ${reason}, gated_at = now()
     where id = ${improvementId} and status in ('pending', 'deferred')`);
}
