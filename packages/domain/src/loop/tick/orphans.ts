import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { encryptField } from '../../crypto/index.ts';
import { isUuid } from '../../ids.ts';
import { lockKey } from '../../memories/store.ts';
import type { Citation, LoopDeps } from '../../types.ts';
import { type LoopState, loopCaller } from '../guard.ts';

/** The most deleted memories one tick handles in one workspace; the next tick takes the rest. */
export const ORPHANS_PER_TICK = 200;

/** The columns of a proposal that hold text drawn from its memories. Each is overwritten with an encrypted empty string. */
const TEXT_COLUMNS = ['title_enc', 'why_enc', 'new_body_enc', 'edits_enc'] as const;

/**
 * Why the loop superseded a proposal: the reason in its loop.supersede event. 'orphaned' is
 * forgetOrphans's, the rest are tick/lifecycle.ts's.
 */
export type SupersedeReason =
  | 'stale'
  | 'restricted'
  | 'replaced'
  | 'locked'
  | 'outdated'
  | 'orphaned';

type Proposal = { id: string; node_id: string; status: string; citations: Citation[] | null };

const ids = (list: string[]) => `{${list.join(',')}}`;
const cites = (proposal: Proposal, memoryId: string) =>
  (proposal.citations ?? []).some((c) => c.kind === 'memory' && c.ref === memoryId);

/**
 * The tick's step for deleted sources and purged folders. An orphan (an extracted memory whose last
 * quote went with a deleted source) is deleted by the delete itself, in the person's transaction
 * (delete_source, packages/db/sql/83-loop-orphans.sql), which leaves its id in loop_orphans. The
 * daily purge of a deleted folder (purge_deleted, 100-purge-deleted.sql) leaves there the id of
 * every memory of the folder it removes. Both list ids only where this step runs: an active key and
 * a live one-brain agent. From that commit on every loop proposal that cites one is hidden from
 * every caller (98-loop-orphan-visibility.sql). This step does the rest, for the ids on that list
 * and nothing else: of the loop's own proposals
 * that cite one and that nobody accepted, it supersedes the pending ones through task 19's
 * supersede (their other memories wait on the file again, so queueDrafts later in the same tick
 * drafts it without the deleted one) and overwrites the title, why, body and edits of all of them
 * (pending, superseded, dismissed) with an encrypted empty string. An accepted proposal and every
 * file version stay as they are: text a person accepted stays. Then it takes the ids off the list
 * and records one loop.orphan event per memory and one loop.supersede event with reason orphaned
 * per proposal it superseded: ids and counts only. At most ORPHANS_PER_TICK memories. Calls no
 * model. Returns the number of memories handled.
 *
 * It needs the workspace only, not the loop's state: the tick also runs it where the loop is
 * switched off (loop_orphan_workspaces() in tick.ts), because a delete must be finished there too.
 * withLoop still wants an active key and a live one-brain agent.
 *
 * Locks: this step's own lock for the workspace (two ticks take turns, so no event is recorded
 * twice), then the files in id order, then the proposals in id order. A file before its proposal
 * is the order of core's accept, the rebase and the draft, so none of them can deadlock with this;
 * an accept that got the file first is seen here as accepted and left alone. No memory row is
 * locked: the memories are gone.
 *
 * loop.orphan is not memory.forget, and no forget:<id> source item is written: a person did not
 * forget this memory, and the same statement learned again from another source is a new memory.
 */
export async function forgetOrphans(
  deps: LoopDeps,
  state: Pick<LoopState, 'workspaceId'>,
): Promise<number> {
  const ws = state.workspaceId;
  return withLoop(deps.db, ws, async (tx, agentId) => {
    await lockKey(tx, `loop-orphans:${ws}`);
    // Read after the lock, in a statement of its own: it sees what the tick before this committed.
    const gone = await tx.execute<{ id: string; on_behalf_of: string | null }>(sql`
      select o.memory_id as id, o.on_behalf_of from loop_orphans o
       where o.workspace_id = ${ws}
         and not exists (select 1 from memories m
                          where m.workspace_id = o.workspace_id and m.id = o.memory_id)
       order by o.created_at, o.memory_id
       limit ${ORPHANS_PER_TICK}`);
    if (gone.length === 0) return 0;
    const goneIds = gone.map((row) => row.id);

    // The loop's own proposals nobody accepted that cite one of them, read with no lock to learn
    // which files to lock. Only this workspace's, and only on a tick after a delete.
    const found = await tx.execute<{ id: string; node_id: string }>(sql`
      select i.id, i.node_id from improvements i
       where i.workspace_id = ${ws} and i.proposed_by = ${agentId} and i.status <> 'accepted'
         and exists (
           select 1 from jsonb_array_elements(case when jsonb_typeof(i.citations) = 'array'
                                                   then i.citations else '[]'::jsonb end) as c
            where c ->> 'kind' = 'memory' and c ->> 'ref' = any (${ids(goneIds)}::text[]))`);
    let proposals: Proposal[] = [];
    if (found.length > 0) {
      const nodeIds = [...new Set(found.map((row) => row.node_id))];
      await tx.execute(sql`
        select 1 from nodes n
         where n.workspace_id = ${ws} and n.id = any (${ids(nodeIds)}::uuid[])
         order by n.id
         for update`);
      // Again under the files' locks: one accepted while this waited is no longer in it.
      proposals = [
        ...(await tx.execute<Proposal>(sql`
          select i.id, i.node_id, i.status, i.citations from improvements i
           where i.workspace_id = ${ws} and i.id = any (${ids(found.map((row) => row.id))}::uuid[])
             and i.status <> 'accepted'
           order by i.id
           for update`)),
      ];
    }

    const superseded: Proposal[] = [];
    for (const proposal of proposals) {
      if (
        (proposal.status === 'pending' || proposal.status === 'deferred') &&
        (await supersede(tx, ws, proposal))
      ) {
        superseded.push(proposal);
      }
    }
    for (const proposal of proposals) {
      const empty: Record<string, Buffer> = {};
      for (const column of TEXT_COLUMNS) {
        // Bound to this row's own id, like every value the row holds.
        empty[column] = Buffer.from(
          await encryptField(tx, deps, ws, `improvements.${column}`, proposal.id, ''),
        );
      }
      await tx.execute(sql`
        update improvements
           set title_enc = ${empty.title_enc}, why_enc = ${empty.why_enc},
               new_body_enc = ${empty.new_body_enc}, edits_enc = ${empty.edits_enc}
         where workspace_id = ${ws} and id = ${proposal.id}`);
    }
    await tx.execute(sql`select clear_loop_orphans(${ids(goneIds)}::uuid[])`);

    // The audit events last: each takes the workspace's audit lock.
    for (const row of gone) {
      await recordAudit(tx, loopCaller(ws, agentId, row.on_behalf_of), {
        action: 'loop.orphan',
        resourceKind: 'memory',
        resourceId: row.id,
        detail: {
          proposals: superseded.filter((proposal) => cites(proposal, row.id)).length,
          erased: proposals.filter((proposal) => cites(proposal, row.id)).length,
        },
      });
    }
    const reason: SupersedeReason = 'orphaned';
    for (const proposal of superseded) {
      await recordAudit(tx, loopCaller(ws, agentId), {
        action: 'loop.supersede',
        resourceKind: 'improvement',
        resourceId: proposal.id,
        detail: { reason },
      });
    }
    return gone.length;
  });
}

/** The memories a proposal cites, as the text of one uuid[] parameter. Also used by tick/lifecycle.ts. */
export const cited = (proposal: { citations: Citation[] | null }): string =>
  `{${(proposal.citations ?? [])
    .filter((citation) => citation.kind === 'memory' && isUuid(citation.ref))
    .map((citation) => citation.ref)
    .join(',')}}`;

/**
 * Supersedes one pending proposal and sets its cited memories waiting on its node again. False when
 * the proposal was decided while this ran: then nothing is touched. The caller records the
 * loop.supersede event. Also used by tick/lifecycle.ts.
 *
 * The node is locked first, then the proposal: the order of core's accept, the draft and the
 * rebase. So an accept or a dismiss that read the proposal pending waits for this transaction,
 * then finds it decided and answers 409, and never undoes what this sets.
 */
export async function supersede(
  tx: Tx,
  ws: string,
  proposal: { id: string; node_id: string; citations: Citation[] | null },
): Promise<boolean> {
  await tx.execute(sql`
    select id from nodes where workspace_id = ${ws} and id = ${proposal.node_id} for update`);
  const changed = await tx.execute(sql`
    update improvements set status = 'superseded'
     where workspace_id = ${ws} and id = ${proposal.id} and status in ('pending', 'deferred')
    returning id`);
  if (changed.length === 0) return false;
  // A memory that may not feed this node must not wait on it. Nothing to delete unless restricted.
  await tx.execute(sql`select drop_restricted_targets(${proposal.id}::uuid)`);
  // Nor may a memory that is no longer live. On a file with no version yet (a new file's or a new
  // skill's) every row goes, so untargetedMemories groups those memories again, and the empty file
  // goes as a dismiss removes it (94-loop-outdated.sql).
  await tx.execute(sql`select drop_superseded_targets(${proposal.id}::uuid)`);
  await tx.execute(sql`
    update memory_targets
       set state = 'waiting', improvement_id = null, considered_version = null, updated_at = now()
     where workspace_id = ${ws} and node_id = ${proposal.node_id}
       and memory_id = any (${cited(proposal)}::uuid[])
       and (improvement_id = ${proposal.id} or improvement_id is null)`);
  return true;
}
