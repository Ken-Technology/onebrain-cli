import { log, loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { memories, memoryTargets, type Tx, withLoop } from '@onebrain/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { assertCanCall } from '../models/call.ts';
import type { DraftJob, LoopDeps } from '../types.ts';
import { clusterMemories, untargetedMemories } from './cluster.ts';
import { type LoopState, loopCaller } from './guard.ts';
import { newFileFolders } from './propose/new-file.ts';
import { DRAFTABLE, MAX_JOB_MEMORIES, uuids } from './propose/select.ts';
import { embeddingModel, targetsFor } from './targets.ts';
import { type Thresholds, thresholds } from './thresholds.ts';

/** How many unfolded memories one run reads, newest first: 200,000 imports cannot stall it. */
export const FIRST_PASS_MEMORIES = 5_000;
/** Memories targeted per transaction, so no transaction holds rows or the audit lock for long. */
export const FIRST_PASS_BATCH = 250;
/**
 * How long the rows of an edit draft the first pass sends stay that job's. Then they count as set
 * back (SET_BACK in propose/select.ts), so the tick drafts the target if they still wait: the job
 * met the cap or endpoint trouble, or was lost. A job that ran wrote them cited or considered.
 * The memories of every draft it sends are held as long (memories.regroup_at): a new-file group
 * has no row to set back, so after the hour the tick's new-file step takes them whatever their
 * age, if they have no row by then (untargetedMemories).
 */
export const FIRST_PASS_HOLD = '1 hour';

type Group = { size: number; job: DraftJob };

/**
 * The first pass: run by the loop-run job when an admin runs it without a date, and once at a
 * workspace's first switch-on. It looks at up to FIRST_PASS_MEMORIES unfolded memories (shared,
 * live, embedded, created before the loop was switched on, never looked at), records their targets,
 * groups them by nearest file and the rest by cluster, and queues one loop-propose job for each of
 * the firstPassGroups largest groups that fit the per-folder limit. The handler drafts each with a
 * direct call, whatever the workspace's mode. Over the cap or with no endpoint it throws LoopWait
 * (assertCanCall) before it marks anything; while the workspace re-embeds it returns 0 and marks
 * nothing. The rows of each edit draft it picks are set back FIRST_PASS_HOLD ahead, and the
 * memories of every draft it picks are marked to regroup as far ahead, in the transaction that
 * picks them and before any job is sent, so a draft that waits is not lost. Returns the number of
 * jobs queued; audit loop.first_pass { groups, memories }, the drafts picked and held.
 */
export async function firstPass(
  deps: LoopDeps,
  state: LoopState,
  options: { maxMemories?: number } = {},
): Promise<number> {
  const t = thresholds(deps.env);
  const workspaceId = state.workspaceId;
  await assertCanCall(deps, workspaceId);
  const ids = await withLoop(deps.db, workspaceId, async (tx) => {
    const model = await embeddingModel(tx, deps.env);
    // A memory looked at during a re-embed would miss the files not re-embedded yet, for good.
    if (model.reindexing) return null;
    return unfoldedMemories(tx, state, model.modelId, options.maxMemories ?? FIRST_PASS_MEMORIES);
  });
  if (!ids) return 0;

  // Targets, batch by batch. Each memory joins the group of its nearest target only.
  const byNode = new Map<string, { memoryId: string; score: number }[]>();
  const loose = new Set<string>();
  for (let i = 0; i < ids.length; i += FIRST_PASS_BATCH) {
    const batch = ids.slice(i, i + FIRST_PASS_BATCH);
    await withLoop(deps.db, workspaceId, async (tx, agentId) => {
      const now = deps.now();
      const rows: (typeof memoryTargets.$inferInsert)[] = [];
      const found: [string, number][] = [];
      for (const memoryId of batch) {
        const targets = await targetsFor(tx, deps, memoryId);
        found.push([memoryId, targets.length]);
        const [nearest] = targets; // targetsFor answers nearest first
        if (!nearest) {
          loose.add(memoryId);
          continue;
        }
        for (const target of targets) {
          rows.push({ workspaceId, memoryId, ...target, createdAt: now, updatedAt: now });
        }
        const members = byNode.get(nearest.nodeId) ?? [];
        members.push({ memoryId, score: nearest.score });
        byNode.set(nearest.nodeId, members);
      }
      if (rows.length > 0) await tx.insert(memoryTargets).values(rows).onConflictDoNothing();
      await tx
        .update(memories)
        .set({ targetedAt: now })
        .where(and(eq(memories.workspaceId, workspaceId), inArray(memories.id, batch)));
      // Last, so the audit chain's workspace lock is held for milliseconds, not the whole batch.
      const caller = loopCaller(workspaceId, agentId);
      for (const [memoryId, targets] of found) {
        await recordAudit(tx, caller, {
          action: 'loop.targets',
          resourceKind: 'memory',
          resourceId: memoryId,
          detail: { targets },
        });
      }
    });
  }

  const chosen = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const groups: Group[] = [];
    for (const [nodeId, members] of byNode) {
      if (members.length < t.draftMinWaiting) continue;
      members.sort((a, b) => b.score - a.score || compare(a.memoryId, b.memoryId));
      const memoryIds = members.slice(0, MAX_JOB_MEMORIES).map((m) => m.memoryId);
      groups.push({
        size: members.length,
        job: { workspaceId, kind: 'edit', nodeId, privateTo: null, memoryIds },
      });
    }
    if (loose.size > 0) {
      // Task 13 returns only memories already looked at (targeted_at set) with no target row.
      const placed = (await untargetedMemories(tx, deps, {}))
        .filter((m) => loose.has(m.id))
        .sort((a, b) => compare(a.id, b.id));
      for (const cluster of clusterMemories(placed, t.clusterFloor)) {
        const folder = cluster[0]?.folderNodeId;
        if (!folder || cluster.length < t.newFileMin) continue;
        const memoryIds = cluster.slice(0, MAX_JOB_MEMORIES).map((m) => m.id);
        groups.push({
          size: cluster.length,
          job: { workspaceId, kind: 'new-file', nodeId: folder, privateTo: null, memoryIds },
        });
      }
    }
    groups.sort(
      (a, b) => b.size - a.size || rank(a) - rank(b) || compare(a.job.nodeId, b.job.nodeId),
    );
    const picked = await pickGroups(tx, workspaceId, agentId, groups, t);
    // The holds in this transaction, before any job is sent: a crash between the send and a later
    // transaction lost a waiting draft. Its memories are older than the first switch-on, which the
    // tick takes only from a row that was set back, or with no row once regroup_at has passed. A
    // new-file group has no row.
    for (const job of picked) {
      await tx.execute(sql`
        update memories set regroup_at = now() + ${FIRST_PASS_HOLD}::interval
         where workspace_id = ${workspaceId} and id = any (${uuids(job.memoryIds)})`);
      if (job.kind !== 'edit') continue;
      await tx.execute(sql`
        update memory_targets set updated_at = now() + ${FIRST_PASS_HOLD}::interval
         where workspace_id = ${workspaceId} and node_id = ${job.nodeId}
           and memory_id = any (${uuids(job.memoryIds)}) and state = 'waiting'`);
    }
    await recordAudit(tx, loopCaller(workspaceId, agentId), {
      action: 'loop.first_pass',
      resourceKind: 'workspace',
      resourceId: workspaceId,
      detail: {
        groups: picked.length,
        memories: picked.reduce((sum, job) => sum + job.memoryIds.length, 0),
      },
    });
    return picked;
  });

  // After the commit: each job drafts directly (the loop-propose handler calls runDraft). A job
  // that is not sent waits out its hold, and the tick drafts its rows.
  let queued = 0;
  for (const job of chosen) {
    try {
      const id = await sendJob(deps.queue, QUEUES.loopPropose, job, {
        singletonKey: loopProposeKey(job),
      });
      if (id) queued += 1; // null: a job for this key already waits, with its own memories
    } catch (error) {
      log.warn('Could not queue a first-pass draft', { workspaceId, name: (error as Error).name });
    }
  }
  return queued;
}

/**
 * Ids of up to `limit` unfolded memories, newest first: shared (a folder, no owner, the folder not
 * under me/ and not deleted), live as core and task 12 count it (valid_to null or ahead), embedded
 * in the workspace's model, created before the loop was last switched on (enabled_at: saved while
 * the loop was off included; the target search takes those made since the first switch-on too,
 * and a memory both look at gets the same rows, as their inserts do nothing on conflict), one the
 * loop may draft from (DRAFTABLE: a tier 6 or capped memory stays unfolded, and a later run takes it
 * once it may be drafted from), and never looked at. The loop role reads every memory of the
 * workspace, private ones too, so this filter is what keeps private memories out.
 */
async function unfoldedMemories(
  tx: Tx,
  state: LoopState,
  modelId: string,
  limit: number,
): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id
    from memories m
    join nodes f on f.workspace_id = m.workspace_id and f.id = m.folder_node_id
    where m.workspace_id = ${state.workspaceId}
      and m.targeted_at is null
      and m.created_at < ${state.enabledAt.toISOString()}::timestamptz
      and m.owner_principal_id is null
      and f.visibility = 'workspace' and f.deleted_at is null
      and m.status in ('unreviewed', 'accepted')
      and (m.valid_to is null or m.valid_to > now())
      and ${DRAFTABLE}
      and exists (
        select 1 from chunks c
        join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
        where c.workspace_id = m.workspace_id and c.owner_kind = 'memory' and c.owner_id = m.id
          and e.model_id = ${modelId} and e.embedding is not null)
    order by m.created_at desc, m.id
    limit ${limit}`);
  return rows.map((row) => row.id);
}

/**
 * The largest groups that fit, at most firstPassGroups. Skipped: a node that is gone; an edit on a
 * node with a pending loop proposal (the normal path owns that target); a new-file group for a
 * folder task 22's newFileFolders refuses (a skill, inside one, or private), or that already has
 * one this run (the loop-propose singleton key holds one waiting job per folder). No folder holds
 * a group back: the gate applies or drops each proposal (S-tier D1).
 */
async function pickGroups(
  tx: Tx,
  workspaceId: string,
  agentId: string,
  groups: Group[],
  t: Thresholds,
): Promise<DraftJob[]> {
  if (groups.length === 0) return [];
  const nodeIds = [...new Set(groups.map((group) => group.job.nodeId))];
  const live = new Set(
    (
      await tx.execute<{ id: string }>(sql`
        select id from nodes
        where workspace_id = ${workspaceId} and id = any (${uuids(nodeIds)}) and deleted_at is null`)
    ).map((row) => row.id),
  );
  const folders = await newFileFolders(
    tx,
    groups.filter((group) => group.job.kind === 'new-file').map((group) => group.job.nodeId),
  );
  // A pending or deferred proposal of the loop keeps its file out of the pass.
  const busy = new Set(
    (
      await tx.execute<{ node_id: string }>(sql`
        select i.node_id from improvements i
        where i.workspace_id = ${workspaceId} and i.status in ('pending', 'deferred') and i.proposed_by = ${agentId}`)
    ).map((row) => row.node_id),
  );
  const chosen: DraftJob[] = [];
  const withNewFile = new Set<string>();
  for (const { job } of groups) {
    if (chosen.length >= t.firstPassGroups) break;
    if (!live.has(job.nodeId)) continue;
    if (job.kind === 'edit' && busy.has(job.nodeId)) continue;
    if (job.kind === 'new-file' && (!folders.has(job.nodeId) || withNewFile.has(job.nodeId))) {
      continue;
    }
    if (job.kind === 'new-file') withNewFile.add(job.nodeId);
    chosen.push(job);
  }
  return chosen;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const rank = (group: Group) => (group.job.kind === 'edit' ? 0 : 1);
