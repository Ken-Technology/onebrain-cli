import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import type { Citation, LoopDeps } from '../../types.ts';
import { type LoopState, loopCaller } from '../guard.ts';
import { outdatedEvidence, restrictedEvidence } from '../hooks/evidence-check.ts';
import { SINCE_FIRST_ON } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';
import { cited, type SupersedeReason, supersede } from './orphans.ts';
import { rebaseProposal } from './rebase.ts';

export { type SupersedeReason, supersede };

type Pending = {
  id: string;
  node_id: string;
  base_version: number;
  current_version: number;
  deleted: boolean;
  ordinary: boolean; // private_to and shared_by are both null
  rebasable: boolean; // its edits are stored and nobody shared it: tick/rebase.ts may rebuild it
  locked: boolean; // an admin locked the file, or a folder above it, for the loop (87-loop-lock.sql)
  citations: Citation[] | null;
};

/**
 * The tick's step for proposals that are already made. Supersedes each pending loop proposal that
 * is locked (an admin locked its file, or a folder above it, for the loop), outdated (a cited
 * memory was corrected or forgotten), stale (its file moved on), restricted (a cited memory may no
 * longer feed the file) or replaced (redraftAfter new memories wait on its file), and sets its
 * live memories waiting again, so the drafting step that runs next (queueDrafts, or the batch job)
 * drafts the target as any other, once it is not locked (supersede, in tick/orphans.ts, says which
 * rows go). A stale proposal whose own edits still fit the file's new version is rebased instead
 * (tick/rebase.ts): a new proposal with the same edits takes its place, with no model call. A
 * locked or outdated one never is: verdict answers both before stale. Sends no job and calls no
 * model. Returns the number of proposals superseded and left to be drafted again; a rebase does
 * not count. A deferred proposal (one the gate has not settled) is superseded by the same rules
 * and never rebased: its redraft goes through the gate again.
 */
export async function settleProposals(deps: LoopDeps, state: LoopState): Promise<number> {
  const { redraftAfter } = thresholds(deps.env);
  const ws = state.workspaceId;
  const settled = await withLoop(deps.db, ws, async (tx, agentId) => {
    const pending = await tx.execute<Pending>(sql`
      select i.id, i.node_id, i.base_version, i.citations,
             coalesce(n.current_version, 0) as current_version,
             n.deleted_at is not null as deleted,
             (i.private_to is null and i.shared_by is null) as ordinary,
             (i.edits_enc is not null and i.shared_by is null and i.status = 'pending') as rebasable,
             loop_locked(i.node_id) as locked
        from improvements i
        join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
       where i.workspace_id = ${ws} and i.status in ('pending', 'deferred') and i.proposed_by = ${agentId}
       order by i.created_at, i.id`);
    const [loop] = await tx.execute<{ paused: boolean }>(sql`
      select exists (select 1 from loop_settings
                      where workspace_id = ${ws} and paused_reason is not null) as paused`);

    const paused = loop?.paused === true;
    // Decide everything first: the audit events take the workspace's audit lock, so they come last.
    const verdicts: { proposal: Pending; reason: SupersedeReason }[] = [];
    const movable: Pending[] = []; // stale, and worth a try as a rebase once this transaction is done
    for (const proposal of pending) {
      const reason = await verdict(tx, state, proposal, redraftAfter, paused);
      if (!reason) continue;
      if (reason === 'stale' && (await couldRebase(tx, state, proposal, redraftAfter, paused))) {
        movable.push(proposal);
      } else {
        verdicts.push({ proposal, reason });
      }
    }
    const done: { id: string; reason: SupersedeReason }[] = [];
    for (const { proposal, reason } of verdicts) {
      if (await supersede(tx, ws, proposal)) done.push({ id: proposal.id, reason });
    }
    for (const { id, reason } of done) {
      await recordAudit(tx, loopCaller(ws, agentId), {
        action: 'loop.supersede',
        resourceKind: 'improvement',
        resourceId: id,
        detail: { reason },
      });
    }
    return { superseded: done.length, movable };
  });

  // Each rebase in a transaction of its own: createLoopImprovement records its audit events
  // inside, so it cannot share the transaction above, where every audit event comes after every
  // write. A rebase that answers false or throws leaves the proposal untouched, and it goes the
  // old way in a second transaction.
  let superseded = settled.superseded;
  for (const proposal of settled.movable) {
    let rebased = false;
    try {
      rebased = await withLoop(deps.db, ws, (tx, agentId) =>
        rebaseProposal(tx, deps, agentId, proposal),
      );
    } catch (error) {
      // The name only: a database error's message holds the query's parameters.
      log.warn('Could not rebase a loop proposal; it is superseded and drafted again', {
        workspaceId: ws,
        improvementId: proposal.id,
        name: error instanceof Error ? error.name : 'Error',
      });
    }
    if (rebased) continue;
    superseded += await withLoop(deps.db, ws, async (tx, agentId) => {
      if (!(await supersede(tx, ws, proposal))) return 0;
      await recordAudit(tx, loopCaller(ws, agentId), {
        action: 'loop.supersede',
        resourceKind: 'improvement',
        resourceId: proposal.id,
        detail: { reason: 'stale' },
      });
      return 1;
    });
  }
  return superseded;
}

/** Which reason supersedes the proposal, the first that applies, or null to leave it pending. */
async function verdict(
  tx: Tx,
  state: LoopState,
  proposal: Pending,
  redraftAfter: number,
  paused: boolean,
): Promise<SupersedeReason | null> {
  // An admin's lock comes first: a locked file is neither rebased nor drafted again until unlock.
  if (proposal.locked) return 'locked';
  // Then a memory that is no longer live (corrected, forgotten): before stale, so a proposal that
  // rests on one is never rebased, and its file is free for a draft from live memories.
  if ((await outdatedEvidence(tx, proposal.id)).length > 0) return 'outdated';
  if (proposal.deleted || Number(proposal.current_version) !== Number(proposal.base_version)) {
    return 'stale';
  }
  if ((await restrictedEvidence(tx, proposal.id)).length > 0) return 'restricted';
  // Only an ordinary proposal on a file that exists is replaced, and only while a redraft can run.
  if (!proposal.ordinary || paused || Number(proposal.current_version) === 0) return null;
  // New rows are counted as dueTargets (propose/select.ts) selects them: a row it would never
  // offer must not outdate a proposal, or the redraft would leave it waiting and the next tick
  // would supersede again. For the same reason only a row made after the proposal is new: the
  // rows the draft limit of 60 left out of a proposal never outdate it, they ride into the next
  // draft. created_at, not updated_at: a supersede sets a row waiting again and keeps its age.
  const [fresh] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n
      from memory_targets t
      join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
     where t.workspace_id = ${state.workspaceId} and t.node_id = ${proposal.node_id}
       and t.state = 'waiting'
       and t.created_at > (select i.created_at from improvements i
                            where i.workspace_id = ${state.workspaceId} and i.id = ${proposal.id})
       and (m.valid_to is null or m.valid_to > now()) and m.status in ('unreviewed', 'accepted')
       and m.folder_node_id is not null
       and ${SINCE_FIRST_ON(state)}
       and t.memory_id <> all (${cited(proposal)}::uuid[])
       and may_feed(m.folder_node_id, m.owner_principal_id, t.node_id)`);
  return (fresh?.n ?? 0) >= redraftAfter ? 'replaced' : null;
}

/**
 * Whether a stale proposal is tried as a rebase (tick/rebase.ts): its file is there, its edits are
 * stored, and at the file's current version nothing else would supersede it. verdict is asked
 * again as if the proposal already sat on that version, so restricted wins over a rebase,
 * replaced still redrafts, and so does any reason added to verdict later.
 */
async function couldRebase(
  tx: Tx,
  state: LoopState,
  proposal: Pending,
  redraftAfter: number,
  paused: boolean,
): Promise<boolean> {
  if (proposal.deleted || !proposal.rebasable) return false;
  const moved = { ...proposal, base_version: proposal.current_version };
  return (await verdict(tx, state, moved, redraftAfter, paused)) === null;
}
