import { loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { DraftJob, LoopDeps } from '../../types.ts';
import type { LoopState } from '../guard.ts';
import { dueFile, ownerOf, recordCheck, renewReview } from '../propose/reverify.ts';
import { DRAFTABLE, feedAllowed, MAX_JOB_MEMORIES } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';

/**
 * The due files a tick reads past reverifyPerTick. reverifyPerTick bounds the files sent to the
 * model; a file with nothing new needs no call, so it is renewed past that bound, and the files
 * that wait for a call (the cap reached, an endpoint down) do not hold back the renewals behind
 * them. Bounded so a large backlog spreads over ticks.
 */
const RENEW_PAST_LIMIT = 50;

/**
 * The memory aliased m is live, one the loop may draft from (DRAFTABLE), and was saved since the
 * last review of the file aliased n (else its creation). The node_meta row is read here: m names
 * the memory.
 */
const NEWER_THAN_REVIEW = sql`m.status in ('unreviewed', 'accepted')
  and (m.valid_to is null or m.valid_to > now())
  and m.created_at > coalesce((select nm.reviewed_at from node_meta nm
                                where nm.workspace_id = n.workspace_id and nm.node_id = n.id),
                               n.created_at)
  and ${DRAFTABLE}`;

/**
 * With the loop off (task 187), what is new about the file aliased n: a live memory saved since
 * its last review (else its creation) that a draft could take for it once the loop is on. Nothing
 * places a memory on a file while the loop is off (memory_targets), so the place decides, by the
 * draft's access rule (feedAllowed): a shared file's own folder, a memory there that may feed it
 * (may_feed); a private file's owner's own private memories. Not tier 6 nor contradicted by the
 * verifier (DRAFTABLE), but one still waiting for its check counts: the check is the loop's, so a
 * memory an agent saved while the loop is off waits for it.
 */
const NEWER_IN_PLACE = sql`exists (
  select 1 from memories m
  where m.workspace_id = n.workspace_id
    and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
    and coalesce(m.source_tier, 4) <> 6 and m.verify_state is distinct from 'unsupported'
    and m.created_at > coalesce((select nm.reviewed_at from node_meta nm
                                  where nm.workspace_id = n.workspace_id and nm.node_id = n.id),
                                 n.created_at)
    and case when n.visibility = 'private'
             then m.folder_node_id is null and m.owner_principal_id = n.owner_principal_id
             else m.folder_node_id = n.parent_id
                  and may_feed(m.folder_node_id, m.owner_principal_id, n.id)
        end)`;

/**
 * S-tier D25: the files due for a check (dueFile), skills and private files too, oldest review
 * (else creation) first. A file with no memory saved about it since its last review (only one the
 * loop may draft from counts: DRAFTABLE, and that may feed it: a private file's owner's own
 * private memories, as for any private draft) is renewed at once as one-brain (loop.reverify
 * consistent), with no model call: nothing new can contradict it. One with newer memories gets a
 * reverify job naming them, privateTo its owner for a private file, in either loop mode, for at
 * most reverifyPerTick files a tick; the rest wait for the next tick. Each file is locked and
 * found due again before it is renewed, so a review a person made meanwhile stands. Answers files
 * renewed plus jobs sent.
 *
 * Where the loop is off the settle job runs it with deps.whileOff (task 184): it only renews. A
 * file with something newer is not picked (its check is a model call, so it waits for the loop),
 * so such files do not hold back the renewals behind them: a newer memory placed on it, even one
 * that may not feed it, which the tick renews; and, since nothing places a memory while the loop
 * is off, a newer memory in its place (NEWER_IN_PLACE, task 187). One saved while the loop is off
 * is placed once it is on again (findTargets), and its draft then reads the file. The renewal is
 * the tick's (renewReview: the cadence of the file or a folder above it).
 */
export async function reverifyFiles(
  deps: LoopDeps,
  state: Pick<LoopState, 'workspaceId'>,
): Promise<number> {
  const ws = state.workspaceId;
  const perTick = thresholds(deps.env).reverifyPerTick;
  const renewOnly = deps.whileOff === true;
  const due = await withLoop(deps.db, ws, (tx, agentId) =>
    tx.execute<{ id: string; owner: string | null }>(sql`
      select n.id, ${ownerOf} as owner
      from nodes n
      left join node_meta m on m.workspace_id = n.workspace_id and m.node_id = n.id
      where n.workspace_id = ${ws} and ${dueFile(deps, agentId)}
        ${
          renewOnly
            ? sql`and not exists (
                select 1 from memory_targets t
                join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
                where t.workspace_id = n.workspace_id and t.node_id = n.id and ${NEWER_THAN_REVIEW})
              and not ${NEWER_IN_PLACE}`
            : sql``
        }
      order by coalesce(m.reviewed_at, n.created_at), n.id
      limit ${perTick + RENEW_PAST_LIMIT}`),
  );
  let calls = 0; // files sent to the model this tick
  let done = 0;
  for (const file of due) {
    const memoryIds = await withLoop(deps.db, ws, async (tx, agentId) => {
      const [still] = await tx.execute<{ id: string }>(sql`
        select n.id
        from nodes n
        left join node_meta m on m.workspace_id = n.workspace_id and m.node_id = n.id
        where n.workspace_id = ${ws} and n.id = ${file.id} and ${dueFile(deps, agentId)}
          and ${ownerOf} is not distinct from ${file.owner}::uuid
          ${renewOnly ? sql`and not ${NEWER_IN_PLACE}` : sql``}
        for update of n`);
      if (!still) return null;
      // Live memories placed on the file (any target state) since its last review, newest first,
      // that the loop may draft from (DRAFTABLE). Not tier 6 nor contradicted (S-tier M10): a fix
      // resting on one is dropped, the file is never renewed, and it would stay overdue for good.
      // Not waiting for its check nor held at the cap either: a reverify job is a draft, and the
      // loop drafts from neither until the memory verifier settles it.
      const newer = await tx.execute<{ id: string }>(sql`
        select m.id
        from memory_targets t
        join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
        join nodes n on n.workspace_id = t.workspace_id and n.id = t.node_id
        where t.workspace_id = ${ws} and t.node_id = ${file.id} and ${NEWER_THAN_REVIEW}
        order by m.created_at desc, m.id
        limit ${MAX_JOB_MEMORIES}`);
      const allowed: string[] = [];
      for (const row of newer) {
        if (await feedAllowed(tx, file.owner, file.id, [row.id])) allowed.push(row.id);
      }
      if (allowed.length > 0) return allowed;
      await renewReview(tx, deps, agentId, ws, file.id);
      await recordCheck(tx, agentId, ws, file.id, 'consistent', file.owner);
      return [];
    });
    if (memoryIds === null) continue; // no longer due
    if (memoryIds.length === 0) {
      done++;
      continue;
    }
    // The tick's calls are spent, or the loop is off: a later tick sends it.
    if (renewOnly || calls >= perTick) continue;
    calls++;
    const job: DraftJob = {
      workspaceId: ws,
      kind: 'reverify',
      nodeId: file.id,
      privateTo: file.owner,
      memoryIds,
    };
    const id = await sendJob(deps.queue, QUEUES.loopPropose, job, {
      singletonKey: loopProposeKey(job),
    });
    if (id) done++;
  }
  return done;
}
