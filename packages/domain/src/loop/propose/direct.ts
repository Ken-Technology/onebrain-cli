import { log } from '@onebrain/core';
import { improvements, type Tx } from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { decryptField } from '../../crypto/index.ts';
import { isLargeDeletion } from '../../files/guard.ts';
import { isUuid, type Loaded, loadImprovements } from '../../improvements/shape.ts';
import { writeImprovementVersion } from '../../improvements/version.ts';
import { redact } from '../../redaction/index.ts';
import { releaseSkill } from '../../skills/index.ts';
import type { Ctx, LoopDeps } from '../../types.ts';
import { recordCited } from '../../usage/loop.ts';
import { holdsErasedTerm } from '../erasure-terms.ts';
import { mayApplyLegacy } from '../gates/legacy-apply.ts';
import { mayApplyPrivate } from '../gates/private-apply.ts';
import { mayApplySkill } from '../gates/skill-apply.ts';
import { loopCaller } from '../guard.ts';
import { outdatedEvidence, restrictedEvidence } from '../hooks/evidence-check.ts';
import { settleImprovement } from '../hooks/settle.ts';
import { addsLinkMark } from '../strip.ts';
import { uuids } from './select.ts';

/**
 * Core's version and improvement helpers take a Ctx. On these paths they read only `keys`
 * (encryptField, decryptField, hashField). apps/worker/src/compare.ts builds one the same way.
 */
export const coreCtx = (deps: LoopDeps): Ctx => ({
  db: deps.db,
  queue: deps.queue,
  keys: deps.keys,
  identity: {} as Ctx['identity'],
  embed: async () => null,
  env: deps.env,
});

/**
 * A later gate's say about a row applyGated would otherwise refuse: true lets the write go on.
 * One per gate, each in its own file under loop/gates/, filled by the task that fills that gate.
 * It reads what it needs by the id, inside the apply's transaction, and writes nothing.
 */
export type ApplyHook = (tx: Tx, deps: LoopDeps, improvementId: string) => Promise<boolean>;

export type ApplyRefusal =
  | 'not_found'
  | 'private'
  | 'not_open'
  | 'not_loop'
  | 'skill'
  | 'moved'
  | 'evidence'
  | 'writers'
  | 'link'
  | 'large_deletion'
  | 'erasure';
export type ApplyResult =
  | { applied: true; version: number }
  | { applied: false; reason: ApplyRefusal };

type Ready = {
  found: Loaded;
  workspaceId: string;
  base: number;
  body: string;
  refs: string[];
  redacted: ReturnType<typeof redact>['found'];
};

/** Ids and a reason word only, never text. */
const refuse = (improvementId: string, reason: ApplyRefusal) => {
  log.info('Direct apply skipped', { improvementId, reason });
  return { reason };
};

/**
 * Every check an apply makes, with the file's node locked and nothing written. It trusts no check
 * its caller made. It reads no folder policy: whether a change goes through the gate was decided
 * when the proposal was created (createLoopImprovement).
 */
async function check(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
  offered: readonly string[],
): Promise<Ready | { reason: ApplyRefusal }> {
  if (!isUuid(improvementId)) return refuse(improvementId, 'not_found');
  const [head] = await tx.execute<{
    workspace_id: string;
    private_to: string | null;
    shared_by: string | null;
  }>(sql`select workspace_id, private_to, shared_by from improvements where id = ${improvementId}`);
  if (!head) return refuse(improvementId, 'not_found');
  // A private proposal applies only where task 08's hook says so (a file in its owner's private
  // space). Then the writers rule below does not apply: a private memory has no shared folder,
  // so writersCovered refuses it, and the owner is the one writer of their private file. One its
  // owner shared for review (shared_by set) is a person's ask and is always refused.
  const ownersOnly =
    head.private_to !== null &&
    head.shared_by === null &&
    (await mayApplyPrivate(tx, deps, improvementId));
  if ((head.private_to !== null || head.shared_by !== null) && !ownersOnly) {
    return refuse(improvementId, 'private');
  }
  const workspaceId = head.workspace_id;
  const ctx = coreCtx(deps);
  const [found] = await loadImprovements(tx, ctx, workspaceId, sql`i.id = ${improvementId}`, 1);
  const open = found?.improvement.status === 'pending' || found?.improvement.status === 'deferred';
  if (!found || !open) return refuse(improvementId, 'not_open');
  if (found.proposedById !== agentId && !(await mayApplyLegacy(tx, deps, improvementId))) {
    return refuse(improvementId, 'not_loop');
  }

  // The lock and the version check core's accept makes. And a skill, which is a prompt every agent
  // follows, applies only where task 09's hook says so: a SKILL.md, new or not, and every other
  // file of a skill, which its next release would pin. Ancestors as core's skillAbove reads them.
  const [node] = await tx.execute<{ current_version: number | null; skill: boolean }>(sql`
    select n.current_version, n.name = 'SKILL.md' or exists (
             select 1 from nodes s
             where s.workspace_id = n.workspace_id and s.id = any (n.ancestors) and s.kind = 'skill'
           ) as skill
    from nodes n where n.id = ${found.nodeId} and n.kind = 'file' and n.deleted_at is null
    for update of n`);
  if (node?.skill && !(await mayApplySkill(tx, deps, improvementId))) {
    return refuse(improvementId, 'skill');
  }
  const base = found.improvement.baseVersion;
  if (!node || Number(node.current_version ?? 0) !== base) return refuse(improvementId, 'moved');

  // The subset rule again, by the same function as core's accept and the tick (task 19), so a
  // proposal refused here is one the tick supersedes as restricted. It skips a ref that is not an
  // id, so such a citation is refused here first.
  const refs = found.improvement.citations.filter((c) => c.kind === 'memory').map((c) => c.ref);
  if (!refs.every(isUuid) || (await restrictedEvidence(tx, improvementId)).length > 0) {
    return refuse(improvementId, 'evidence');
  }
  // And every cited memory still live: one a person forgot or corrected while the verifier read
  // the change (the gate's call runs with no transaction open) is not applied (D16). The gate
  // locks the cited memories before it applies, so this read stands until the commit.
  if ((await outdatedEvidence(tx, improvementId)).length > 0) {
    return refuse(improvementId, 'evidence');
  }
  // And the writers: the readers rule lets a memory from an open folder feed a file in a narrower
  // one, so without this whoever writes the open folder would change that file by saying so in a
  // session. Such a proposal is refused. Over every memory the draft read, not only the ones it
  // cites: nothing ties an edit's text to the memory it names (propose/edits.ts checks the numbers
  // only), so the model's own account is not trusted.
  if (
    !offered.every(isUuid) ||
    (!ownersOnly && !(await writersCovered(tx, found.nodeId, [...refs, ...offered])))
  ) {
    return refuse(improvementId, 'writers');
  }

  // The last checks before a change goes out with no person looking: redacted as putFile redacts
  // every body, then no link, image, tag or address the file did not already hold, as written,
  // and no large deletion (AMEM-103): the loop builds its change from exact edits, so one that
  // removes most of the file is rare. Both bodies as stored.
  const proposed = await decryptField(
    tx,
    ctx,
    workspaceId,
    'improvements.new_body_enc',
    found.improvement.id,
    found.newBodyEnc,
  );
  const { text: body, found: redacted } = redact(proposed);
  const baseBody = await bodyAt(tx, ctx, workspaceId, found.nodeId, base);
  if (addsLinkMark(baseBody, body)) return refuse(improvementId, 'link');
  if (isLargeDeletion(baseBody, body)) return refuse(improvementId, 'large_deletion');
  // And no term an erasure not yet ended is taking out (task 200): the erasure's file pass masks
  // this proposal too, and the row waits for it, deferred (no gate drops it for this).
  if (await holdsErasedTerm(tx, deps, workspaceId, [body])) return refuse(improvementId, 'erasure');
  return { found, workspaceId, base, body, refs, redacted };
}

/** Why an apply would refuse this improvement now, or null. Writes nothing. */
export async function refusalOf(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
  offered: readonly string[] = [],
): Promise<ApplyRefusal | null> {
  const ready = await check(tx, deps, agentId, improvementId, offered);
  return 'reason' in ready ? ready.reason : null;
}

/**
 * Applies a loop improvement that is deferred (or pending): the new version (change_kind
 * improvement, author one-brain), the improvement accepted by one-brain with the version it wrote,
 * the cited memories settled, their use recorded, and loop.apply last. A refusal writes nothing
 * and says why as a code. `offered` is every memory the draft was shown; left out, the citations
 * are all it read. It sends no job: the caller queues the chunk job after its commit. Safe to run
 * twice: the second run finds the improvement accepted and answers not_open.
 */
export async function applyGated(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
  offered: readonly string[] = [],
): Promise<ApplyResult> {
  const ready = await check(tx, deps, agentId, improvementId, offered);
  if ('reason' in ready) return { applied: false, reason: ready.reason };
  const { found, workspaceId, base, body, refs, redacted } = ready;
  const ctx = coreCtx(deps);
  const caller = loopCaller(workspaceId, agentId);
  const { node, version } = await writeImprovementVersion(tx, ctx, caller, found, base + 1, body);
  await tx
    .update(improvements)
    .set({
      status: 'accepted',
      decidedBy: agentId,
      decidedAt: deps.now(),
      appliedVersion: version.version,
      deferredReason: null,
    })
    .where(eq(improvements.id, improvementId));
  await settleImprovement(tx, improvementId, 'accepted'); // the cited memories become accepted
  // As core's accept does (improvements/accept.ts). It does nothing for a file outside a skill,
  // or a private one; it matters once task 09's hook lets a skill through.
  if (node.visibility !== 'private') await releaseSkill(tx, ctx, caller, node);
  await recordCited(tx, deps, agentId, refs);
  await recordAudit(tx, caller, {
    action: 'loop.apply',
    resourceKind: 'improvement',
    resourceId: improvementId,
    detail: {
      nodeId: found.nodeId,
      version: version.version,
      ...(Object.keys(redacted).length > 0 ? { redacted } : {}),
    },
  });
  return { applied: true, version: version.version };
}

/** applyGated as a yes or no, for callers that need no reason. */
export async function applyDirect(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  improvementId: string,
  offered: readonly string[] = [],
): Promise<boolean> {
  return (await applyGated(tx, deps, agentId, improvementId, offered)).applied;
}

/**
 * Whether everyone who may write the place of each given memory may also write the file
 * (writers_of in packages/db/sql/95-writers-of.sql). False for a memory that is gone, for one with
 * no folder (private: no shared set of writers stands behind it), and for a folder nobody may
 * write, which would pass every subset test. One answer per folder: most memories share one.
 */
async function writersCovered(tx: Tx, nodeId: string, memoryIds: string[]): Promise<boolean> {
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return true;
  const [row] = await tx.execute<{ ok: boolean }>(sql`
    with cited as (select m.id, m.folder_node_id from memories m where m.id = any (${uuids(ids)})),
    places as (
      select p.folder_node_id, writers_of(p.folder_node_id) as writers
      from (select distinct folder_node_id from cited) p
    )
    select (select count(*) from cited) = ${ids.length}
           and coalesce(bool_and(p.folder_node_id is not null and cardinality(p.writers) > 0
                                 and p.writers <@ (select writers_of(${nodeId}::uuid))), false) as ok
    from places p`);
  return row?.ok === true;
}

/** The body of one version of a file; '' for version 0. */
async function bodyAt(tx: Tx, ctx: Ctx, workspaceId: string, nodeId: string, version: number) {
  if (version === 0) return '';
  const [row] = await tx.execute<{ id: string; body_enc: Buffer }>(
    sql`select id, body_enc from file_versions where node_id = ${nodeId} and version = ${version}`,
  );
  return row
    ? decryptField(tx, ctx, workspaceId, 'file_versions.body_enc', row.id, row.body_enc)
    : '';
}
